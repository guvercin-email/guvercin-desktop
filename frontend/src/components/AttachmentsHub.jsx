import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiFetch } from '../utils/api.js'
import {
  attachmentPath, downloadAttachment, formatAttachmentSize, listAttachments,
} from '../utils/attachmentsApi.js'
import EmptyState from './common/EmptyState.jsx'
import './AttachmentsHub.css'

const CATEGORIES = {
  all: 'All',
  images: 'Images',
  documents: 'Documents',
  archives: 'Archives',
  other: 'Other',
}
const PAGE_SIZE = 50
const EMPTY_FILTERS = { search: '', sender: '', size: '' }
const PREVIEW_TYPES = new Set(['image/avif', 'image/gif', 'image/jpeg', 'image/png', 'image/webp'])

function AttachmentPreview({ attachment }) {
  const { t } = useTranslation()
  const box = useRef(null)
  const [preview, setPreview] = useState(null)
  const path = attachmentPath(attachment)
  const canPreview = PREVIEW_TYPES.has(attachment.content_type?.split(';', 1)[0].trim().toLowerCase())
    && attachment.size_bytes <= 2 * 1024 * 1024

  const url = canPreview && preview?.path === path ? preview.url : null

  useEffect(() => {
    if (!canPreview || !box.current || typeof IntersectionObserver === 'undefined') return
    const controller = new AbortController()
    let objectUrl
    let started = false
    const observer = new IntersectionObserver(async ([entry]) => {
      if (!entry?.isIntersecting || started || controller.signal.aborted) return
      started = true
      observer.disconnect()
      try {
        const response = await apiFetch(path, { signal: controller.signal })
        if (!response.ok) return
        const blob = await response.blob()
        if (controller.signal.aborted || blob.size > 2 * 1024 * 1024 || !PREVIEW_TYPES.has(blob.type)) return
        objectUrl = URL.createObjectURL(blob)
        setPreview({ url: objectUrl, path })
      } catch {
        // Keep the file label if the cached preview is unavailable.
      }
    })
    observer.observe(box.current)
    return () => {
      observer.disconnect()
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [canPreview, path])

  const extension = attachment.filename.split('.').pop()
  const label = extension !== attachment.filename && /^[a-z0-9]{1,5}$/i.test(extension)
    ? extension.toUpperCase()
    : t(CATEGORIES[attachment.category] || CATEGORIES.other)

  return (
    <div className="attachments-hub__preview" ref={box} aria-hidden="true">
      {url ? <img src={url} alt="" onError={() => { URL.revokeObjectURL(url); setPreview(null) }} /> : <span>{label}</span>}
    </div>
  )
}

function AttachmentCard({ attachment, gallery, onOpenMessage }) {
  const { t } = useTranslation()
  const [downloading, setDownloading] = useState(false)
  const [error, setError] = useState(null)

  async function download() {
    setDownloading(true)
    setError(null)
    try {
      await downloadAttachment(attachment)
    } catch (error) {
      setError(error?.message || t('Download failed'))
    } finally {
      setDownloading(false)
    }
  }

  return (
    <li className="attachments-hub__card">
      {gallery && <AttachmentPreview attachment={attachment} />}
      <div className="attachments-hub__detail">
        <strong><bdi>{attachment.filename}</bdi></strong>
        <span>{formatAttachmentSize(attachment.size_bytes)} · {t(CATEGORIES[attachment.category] || CATEGORIES.other)}</span>
        {attachment.subject && <span><bdi>{attachment.subject}</bdi></span>}
        <span><bdi>{attachment.sender_name || attachment.sender_address}</bdi></span>
      </div>
      <div className="attachments-hub__actions">
        <button type="button" disabled={downloading} onClick={download}>
          {downloading ? t('Downloading…') : t('Download')}
        </button>
        {onOpenMessage && (
          <button type="button" onClick={() => onOpenMessage(attachment)}>{t('Open message')}</button>
        )}
      </div>
      {error && <span className="attachments-hub__error" role="alert">{error}</span>}
    </li>
  )
}

function AttachmentBrowser({ accountId, onOpenMessage }) {
  const { t } = useTranslation()
  const [category, setCategory] = useState('all')
  const [draft, setDraft] = useState(EMPTY_FILTERS)
  const [filters, setFilters] = useState(EMPTY_FILTERS)
  const [view, setView] = useState('gallery')
  const [offset, setOffset] = useState(0)
  const [retry, setRetry] = useState(0)
  const [result, setResult] = useState(null)
  const request = useMemo(() => ({
    category, offset, retry,
    search: filters.search,
    sender: filters.sender,
    minSize: filters.size ? Number(filters.size) * 1_048_576 : undefined,
  }), [category, filters, offset, retry])
  const current = result?.request === request ? result : null

  useEffect(() => {
    const controller = new AbortController()
    listAttachments(accountId, { ...request, limit: PAGE_SIZE, signal: controller.signal }).then(
      (page) => {
        if (!controller.signal.aborted) setResult({ request, page })
      },
      (error) => {
        if (!controller.signal.aborted) setResult({ request, error: error?.message || t('Could not load attachments') })
      },
    )
    return () => controller.abort()
  }, [accountId, request, t])

  return (
    <section className="attachments-hub" aria-label={t('Attachments')}>
      <div className="attachments-hub__toolbar">
        <form role="search" onSubmit={(event) => {
          event.preventDefault()
          setFilters({ search: draft.search.trim(), sender: draft.sender.trim(), size: draft.size })
          setOffset(0)
        }}>
          <label>{t('Search filenames')}
            <input type="search" placeholder={t('Search filenames')} value={draft.search}
              onChange={(event) => setDraft({ ...draft, search: event.target.value })} />
          </label>
          <label>{t('Sender name or address')}
            <input type="search" value={draft.sender}
              onChange={(event) => setDraft({ ...draft, sender: event.target.value })} />
          </label>
          <label>{t('Minimum attachment size')}
            <select value={draft.size} onChange={(event) => setDraft({ ...draft, size: event.target.value })}>
              <option value="">{t('Any size')}</option>
              {[1, 5, 10].map((size) => <option key={size} value={size}>{t('At least {{size}} MiB', { size })}</option>)}
            </select>
          </label>
          <button type="submit">{t('Search')}</button>
          <button type="button" onClick={() => {
            setDraft(EMPTY_FILTERS)
            setFilters(EMPTY_FILTERS)
            setOffset(0)
          }}>{t('Clear filters')}</button>
        </form>
        <div className="attachments-hub__actions" role="group" aria-label={t('Attachment layout')}>
          {['gallery', 'list'].map((layout) => (
            <button key={layout} type="button" aria-pressed={view === layout} onClick={() => setView(layout)}>
              {layout === 'gallery' ? t('Gallery') : t('List')}
            </button>
          ))}
        </div>
      </div>
      <div className="attachments-hub__actions" role="group" aria-label={t('Attachment category')}>
        {Object.entries(CATEGORIES).map(([value, label]) => (
          <button key={value} type="button" aria-pressed={category === value} onClick={() => {
            setCategory(value)
            setOffset(0)
          }}>{t(label)}</button>
        ))}
      </div>

      <div aria-busy={!current}>
        {!current && <EmptyState compact title={t('Loading attachments…')} />}
        {current?.error && (
          <EmptyState compact variant="error" title={t('Could not load attachments')} description={current.error}
            actionLabel={t('Try again')} onAction={() => setRetry((value) => value + 1)} />
        )}
        {current?.page && (
          current.page.attachments.length ? (
            <ul className={`attachments-hub__items attachments-hub__items--${view}`}>
              {current.page.attachments.map((attachment) => (
                <AttachmentCard key={attachmentPath(attachment)} attachment={attachment}
                  gallery={view === 'gallery'} onOpenMessage={onOpenMessage} />
              ))}
            </ul>
          ) : (
            <EmptyState title={t('No attachments found')} description={t('Attachments from messages cached offline appear here.')} />
          )
        )}
      </div>
      {(offset > 0 || current?.page?.next_offset != null) && (
        <div className="attachments-hub__actions" role="group" aria-label={t('Attachment pages')}>
          <button type="button" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>
            {t('Previous')}
          </button>
          <button type="button" disabled={current?.page?.next_offset == null}
            onClick={() => setOffset(current.page.next_offset)}>{t('Next')}</button>
        </div>
      )}
    </section>
  )
}

export default function AttachmentsHub({ accountId, onOpenMessage }) {
  const { t } = useTranslation()
  if (accountId == null) return <EmptyState title={t('Select an account to browse attachments')} />
  return <AttachmentBrowser key={accountId} accountId={accountId} onOpenMessage={onOpenMessage} />
}
