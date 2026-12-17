import { confirmDialog, promptDialog } from '../utils/dialog.js'
import { notify } from '../utils/notify.js'
import { planMailDelete, resolveTrashMailbox } from '../utils/mailSafety.js'
import CalendarInvitation from '../components/CalendarInvitation.jsx'
import OfficeAttachmentPreview from '../components/OfficeAttachmentPreview.jsx'
import MailReadingControls, { useMailReadingSettings } from '../components/MailReadingControls.jsx'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiFetch, downloadApiFile } from '../utils/api.js'
import { mailboxIdentity, mailQuery } from '../utils/mailIdentity.js'
import { getUIPreferences } from '../utils/uiPreferences.js'
import { normalizeMailboxResponse } from '../utils/mailboxes.js'
import ExternalLinkPrompt from '../components/ExternalLinkPrompt.jsx'
import MailAuthBanner from '../components/MailAuthBanner.jsx'
import ListUnsubscribeBanner from '../components/ListUnsubscribeBanner.jsx'
import MailHeadersPanel from '../components/MailHeadersPanel.jsx'
import {
  copyTextToClipboard,
  getLinkClickBehavior,
  getUrlDomain,
  installIframeLinkInterceptor,
  openExternalUrl,
  sanitizeMailHtml,
  setDomainLinkBehavior,
  setLinkClickBehavior,
} from '../utils/externalLinks.js'
import { getMailSanitizeOptions } from '../utils/mailRenderOptions.js'
import {
  buildHeaderFallback,
  buildHeadersFileName,
  fullMessageFromRawBytes,
  mailHeadersKey,
} from '../utils/mailHeaders.js'
import './DashboardPage.css'
import { invoke } from '@tauri-apps/api/core'

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes === 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let index = 0
  let value = bytes
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${value.toFixed(1)} ${units[index]}`
}

function safeParse(json) {
  try {
    return JSON.parse(json)
  } catch {
    return null
  }
}

function isLabelMailbox(value) {
  return /^(Labels|Etiketler|\[Labels\])(\/|$)/i.test((value || '').trim())
}

function isMoveTargetMailbox(value) {
  const mailbox = (value || '').trim()
  if (!mailbox || ['Folders', 'Etiketler', 'Labels', '[Labels]'].includes(mailbox)) return false
  return !isLabelMailbox(mailbox)
}

function getMailboxNamespacePrefix(mailboxes, namespaceRoots) {
  const root = namespaceRoots.find((candidate) => (
    Array.isArray(mailboxes)
    && mailboxes.some((mailbox) => mailbox === candidate || mailbox.startsWith(`${candidate}/`))
  ))
  return root ? `${root}/` : ''
}

function applyMailboxNamespace(name, prefix) {
  const trimmed = (name || '').trim().replace(/^\/+|\/+$/g, '')
  if (!trimmed) return ''
  if (!prefix || trimmed.startsWith(prefix)) return trimmed
  return `${prefix}${trimmed}`
}

function getDetachedLabelHint() {
  try {
    const hint = typeof window !== 'undefined' ? window.__GUV_DETACHED__ : null
    return typeof hint?.label === 'string' ? hint.label : ''
  } catch {
    return ''
  }
}

export function resolveDetachedMailIdentity(data) {
  const mail = data?.mail || null
  const rawAccountId = data?.accountId ?? mail?.accountId ?? mail?.account_id ?? null
  const accountId = rawAccountId != null && String(rawAccountId).trim() !== '' ? rawAccountId : null
  const rawMailbox = (typeof mail?.mailbox === 'string' && mail.mailbox.trim())
    ? mail.mailbox.trim()
    : (typeof mail?.folder === 'string' && mail.folder.trim())
      ? mail.folder.trim()
      : (typeof data?.mailbox === 'string' && data.mailbox.trim())
        ? data.mailbox.trim()
        : ''
  const mailbox = rawMailbox ? mailboxIdentity(rawMailbox) : ''
  const rawUid = mail?.id ?? mail?.uid ?? null
  const uid = rawUid != null && String(rawUid).trim() !== '' ? String(rawUid).trim() : ''
  const rawUidValidity = mail?.uid_validity ?? mail?.uidValidity ?? data?.uid_validity ?? data?.uidValidity
  const parsedUidValidity = Number(rawUidValidity)
  const uidValidity = Number.isFinite(parsedUidValidity) && parsedUidValidity >= 0 ? parsedUidValidity : 0
  return { accountId, mail, mailbox, uid, uidValidity }
}

export function buildDetachedActionPayload(identity, actionType, payload = {}) {
  if (!identity?.accountId || !identity?.uid || !identity?.mailbox) return null
  return {
    action_type: actionType,
    target_uid: identity.uid,
    target_folder: identity.mailbox,
    uid_validity: identity.uidValidity ?? 0,
    payload,
  }
}

export function buildDetachedContentPaths(identity, preferOffline) {
  if (!identity?.accountId || !identity?.uid || !identity?.mailbox) return null
  const encodedUid = encodeURIComponent(identity.uid)
  const mailboxParam = `?${mailQuery(identity.mailbox, identity.uidValidity)}`
  const offlinePath = `/api/offline/${identity.accountId}/local-content/${encodedUid}${mailboxParam}`
  const onlinePath = `/api/mail/${identity.accountId}/content/${encodedUid}${mailboxParam}`
  return preferOffline
    ? { primaryPath: offlinePath, fallbackPath: onlinePath }
    : { primaryPath: onlinePath, fallbackPath: offlinePath }
}

export default function DetachedMailWindow({ initialLabel = '' } = {}) {
  const { t } = useTranslation()
  const readingSettings = useMailReadingSettings()
  const [windowLabel, setWindowLabel] = useState(() => initialLabel || getDetachedLabelHint())
  const [data, setData] = useState(null)
  const [mailContent, setMailContent] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [folders, setFolders] = useState([])
  const [mailboxRoles, setMailboxRoles] = useState({})
  const [isMoveMenuOpen, setIsMoveMenuOpen] = useState(false)
  const [movePopoverStyle, setMovePopoverStyle] = useState(null)
  const [headersPanel, setHeadersPanel] = useState({
    open: false,
    key: '',
    text: '',
    loading: false,
    error: '',
    copied: false,
  })
  const submenuScrollRef = useRef(null)
  const moveMenuRef = useRef(null)
  const iframeRef = useRef(null)
  const linkCleanupRef = useRef(null)

  const [externalLinkPromptUrl, setExternalLinkPromptUrl] = useState(null)

  const handleExternalLink = useCallback(async (url) => {
    const behavior = await getLinkClickBehavior(url)
    if (behavior === 'open') {
      await openExternalUrl(url)
      return
    }
    if (behavior === 'copy') {
      await copyTextToClipboard(url)
      return
    }
    setExternalLinkPromptUrl(url)
  }, [])

  const closeExternalLinkPrompt = useCallback(() => setExternalLinkPromptUrl(null), [])

  const onExternalLinkPromptSelect = useCallback(async (action, remember, rememberDomain) => {
    const url = externalLinkPromptUrl
    setExternalLinkPromptUrl(null)
    if (!url) return
    if (action === 'open') {
      await openExternalUrl(url)
    } else if (action === 'copy') {
      await copyTextToClipboard(url)
    }
    
    if (action === 'open' || action === 'copy') {
      if (remember) {
        await setLinkClickBehavior(action)
      } else if (rememberDomain) {
        const domain = getUrlDomain(url)
        if (domain) {
          await setDomainLinkBehavior(domain, action)
        }
      }
    }
  }, [externalLinkPromptUrl])


  // Resize helper: compute content height and set iframe height so the mail
  // doesn't collapse into a tiny band in detached windows.
  const resizeIframeToContent = useCallback((iframe) => {
    if (!iframe) return
    try {
      const doc = iframe.contentDocument
      if (!doc) return
      const body = doc.body
      const html = doc.documentElement
      const height = Math.max(
        1,
        Math.ceil(
          Math.max(
            html?.scrollHeight || 0,
            body?.scrollHeight || 0,
            html?.getBoundingClientRect?.().height || 0,
            body?.getBoundingClientRect?.().height || 0,
          ),
        ),
      )
      iframe.style.height = `${height}px`
    } catch {
      // ignore (sandbox / cross-origin)
    }
  }, [])

  const attachIframeImageListeners = useCallback((iframe) => {
    if (!iframe) return
    try {
      const doc = iframe.contentDocument
      const images = Array.from(doc?.images || [])
      images.forEach((img) => {
        if (!img) return
        if (img.complete && img.naturalWidth > 0) return
        const done = () => {
          img.removeEventListener('load', done)
          img.removeEventListener('error', done)
          resizeIframeToContent(iframe)
        }
        img.addEventListener('load', done, { once: true })
        img.addEventListener('error', done, { once: true })
      })
    } catch {
      // ignore
    }
  }, [resizeIframeToContent])

  const mailIdentity = useMemo(() => resolveDetachedMailIdentity(data), [data])
  const { accountId, mail, mailbox, uid, uidValidity } = mailIdentity
  const preferOffline = !!data?.preferOffline
  const isImported = mail?.isImported === true
  const attachmentUid = mailContent?.id ?? uid
  const mailImageScope = useMemo(() => ({
    accountId,
    mailbox,
    uid: attachmentUid,
    uidValidity,
    attachments: mailContent?.attachments,
  }), [accountId, attachmentUid, mailbox, mailContent?.attachments, uidValidity])

  const handleIframeLoad = useCallback(() => {
    const iframe = iframeRef.current
    if (!iframe) return
    resizeIframeToContent(iframe)
    attachIframeImageListeners(iframe)
    if (linkCleanupRef.current) linkCleanupRef.current()
    linkCleanupRef.current = installIframeLinkInterceptor(
      iframe,
      (href) => { handleExternalLink(href) },
      mailImageScope,
    )
    window.setTimeout(() => resizeIframeToContent(iframe), 50)
    window.setTimeout(() => resizeIframeToContent(iframe), 250)
  }, [resizeIframeToContent, attachIframeImageListeners, handleExternalLink, mailImageScope])

  useEffect(() => {
    return () => {
      if (linkCleanupRef.current) {
        linkCleanupRef.current()
        linkCleanupRef.current = null
      }
    }
  }, [])

  const subject = useMemo(() => mailContent?.subject || mail?.subject || t('(No Subject)'), [mailContent, mail, t])
  const fromLine = useMemo(() => {
    if (!mail) return '-'
    if (mailContent?.from_name && mailContent?.from_address) {
      return `${mailContent.from_name} <${mailContent.from_address}>`
    }
    return mail?.address || mail?.name || '-'
  }, [mail, mailContent])
  const readToggleLabel = mail?.seen === true ? 'Unread' : 'Read'
  const moveFolderOptions = useMemo(
    () => folders.filter(isMoveTargetMailbox),
    [folders],
  )

  const patchMail = useCallback((patch) => {
    setData((prev) => (
      prev?.mail ? { ...prev, mail: { ...prev.mail, ...patch } } : prev
    ))
  }, [])

  const syncPopoverPosition = useCallback((menuRef, setStyle) => {
    const node = menuRef.current
    if (!node) {
      setStyle(null)
      return
    }

    const rect = node.getBoundingClientRect()
    const estimatedWidth = 220
    const left = Math.min(
      Math.max(12, rect.left),
      Math.max(12, window.innerWidth - estimatedWidth - 12),
    )

    setStyle({
      left: `${left}px`,
      top: `${rect.bottom + 6}px`,
    })
  }, [])

  const readHandledRef = useRef(false)
  const { markAsReadDelaySeconds } = getUIPreferences(accountId)
  const queueAction = useCallback(async (actionType, payload = {}, showError = true) => {
    const actionBody = buildDetachedActionPayload(mailIdentity, actionType, payload)
    if (!actionBody) return false
    try {
      const response = await apiFetch(`/api/offline/${mailIdentity.accountId}/actions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(actionBody),
      })
      if (response.ok) return true
    } catch {
      // Keep the current message visible if the action could not be queued.
    }
    if (showError) notify.error(t('Could not queue {{count}} message actions.', { count: 1 }))
    return false
  }, [mailIdentity, t])

  useEffect(() => {
    document.body.style.padding = '0'
    document.body.style.margin = '0'
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.padding = ''
      document.body.style.margin = ''
      document.body.style.overflow = ''
    }
  }, [])

  useEffect(() => {
    if (windowLabel) return () => {}
    let active = true
    const detectLabel = async () => {
      try {
        const { getCurrentWebviewWindow } = await import('@tauri-apps/api/webviewWindow')
        const label = getCurrentWebviewWindow().label
        if (!active) return
        setWindowLabel(label)
      } catch {
        // Try the next raw source.
      }
    }
    detectLabel()
    return () => { active = false }
  }, [windowLabel])

  useEffect(() => {
    if (!windowLabel) return
    let active = true
    const fetchData = async () => {
      try {
        const json = await invoke('get_mail_window_data', { label: windowLabel })
        if (!active) return
        if (json) {
          const parsed = safeParse(json)
          setData(parsed)
          setMailContent(parsed?.mailContent || null)
        }
      } catch {
        // ignore errors while fetching window data
      }
    }
    fetchData()
    return () => { active = false }
  }, [windowLabel])

  useEffect(() => {
    const contentPaths = buildDetachedContentPaths(mailIdentity, preferOffline)
    if (!mail || !contentPaths || mailContent) return
    let active = true
    const timeoutId = setTimeout(() => {
      if (!active) return
      setError(t('Content loading timed out.'))
      setLoading(false)
    }, 20000)
    setLoading(true)
    setError('')
    const fetchContent = async () => {
      const { primaryPath, fallbackPath } = contentPaths

      const loadFromPath = async (path) => {
        const res = await apiFetch(path, { cache: 'no-store' })
        if (!res.ok) {
          let message = t('Content could not be loaded')
          try {
            const body = await res.json()
            if (typeof body?.error === 'string' && body.error.trim()) {
              message = body.error
            }
          } catch {
            // ignore JSON parse errors from error bodies
          }
          throw new Error(message)
        }
        return res.json()
      }

      try {
        return await loadFromPath(primaryPath)
      } catch (primaryError) {
        if (primaryPath === fallbackPath) {
          throw primaryError
        }
        return loadFromPath(fallbackPath)
      }
    }

    fetchContent()
      .then((json) => {
        if (!active) return
        clearTimeout(timeoutId)
        setMailContent(json)
        setLoading(false)
      })
      .catch((err) => {
        if (!active) return
        clearTimeout(timeoutId)
        setError(err?.message || t('Unknown error'))
        setLoading(false)
      })
    return () => {
      active = false
      clearTimeout(timeoutId)
    }
  }, [mail, mailContent, mailIdentity, preferOffline, t])

  useEffect(() => {
    if (!accountId) return
    let active = true
    const loadFolders = async () => {
      try {
        let res = await apiFetch(`/api/offline/${accountId}/local-mailboxes`, { cache: 'no-store' })
        if (res.ok && active) {
          const json = await res.json()
          const normalized = normalizeMailboxResponse(json)
          setFolders(normalized.allMailboxes)
          if (Object.keys(normalized.roles).length > 0) setMailboxRoles(normalized.roles)
        }
        res = await apiFetch(`/api/mail/${accountId}/mailboxes`, { cache: 'no-store' })
        if (res.ok && active) {
          const json = await res.json()
          const normalized = normalizeMailboxResponse(json)
          setFolders(normalized.allMailboxes)
          setMailboxRoles(normalized.roles)
        }
      } catch {
        // ignore folder loading errors
      }
    }
    loadFolders()
    return () => { active = false }
  }, [accountId])

  useEffect(() => {
    if (isImported || !mailContent || mail?.seen === true || !(uidValidity > 0) || !mailbox || loading || readHandledRef.current) return
    const timer = window.setTimeout(async () => {
      if (readHandledRef.current) return
      readHandledRef.current = true
      if (await queueAction('mark_read', {}, false)) patchMail({ seen: true })
    }, markAsReadDelaySeconds * 1000)
    return () => window.clearTimeout(timer)
  }, [isImported, loading, mail?.seen, mailContent, mailbox, markAsReadDelaySeconds, patchMail, queueAction, uidValidity])

  useEffect(() => {
    if (!isMoveMenuOpen) {
      setMovePopoverStyle(null)
      return
    }

    const sync = () => {
      syncPopoverPosition(moveMenuRef, setMovePopoverStyle)
    }

    const frameId = window.requestAnimationFrame(sync)
    const scrollNode = submenuScrollRef.current

    window.addEventListener('resize', sync)
    window.addEventListener('scroll', sync, true)
    scrollNode?.addEventListener('scroll', sync)

    return () => {
      window.cancelAnimationFrame(frameId)
      window.removeEventListener('resize', sync)
      window.removeEventListener('scroll', sync, true)
      scrollNode?.removeEventListener('scroll', sync)
    }
  }, [isMoveMenuOpen, syncPopoverPosition])

  const closeWindow = async () => {
    try {
      if (!windowLabel) {
        window.close()
        return
      }
      await invoke('close_mail_window', { label: windowLabel })
    } catch {
      window.close()
    }
  }

  const createMailbox = async (name) => {
    const mailboxName = (name || '').trim()
    if (!accountId || !mailboxName) return false
    try {
      const res = await apiFetch(`/api/mail/${accountId}/mailboxes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: mailboxName }),
      })
      if (!res.ok) return false
      setFolders((prev) => (prev.includes(mailboxName) ? prev : [...prev, mailboxName]))
      return true
    } catch {
      return false
    }
  }

  const openMailto = async (params) => {
    if (data.accountEmail && String(accountId) !== localStorage.getItem('current_account_id')) {
      try {
        const source = 'reply'
        const draft = { ...params, plainBody: params.body || '', from: data.accountEmail }
        await invoke('open_compose_window', {
          label: `compose-${crypto.randomUUID()}`,
          composeDataJson: JSON.stringify({ accountId, accountEmail: data.accountEmail, source, draft }),
        })
      } catch (error) {
        notify.error(error.message || t('Could not open the message.'))
      }
      return
    }
    const search = new URLSearchParams()
    Object.entries(params).forEach(([key, value]) => {
      if (value) search.set(key, value)
    })
    window.location.href = `mailto:${params.to || ''}?${search.toString()}`
  }

  const triggerBrowserDownload = useCallback((fileName, mimeType, bytes) => {
    const blob = new Blob([bytes], { type: mimeType || 'application/octet-stream' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = fileName || 'download'
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 250)
  }, [])

  const fetchMailRawBytes = useCallback(async () => {
    if (!accountId || !uid || !mailbox || isImported) return null
    const encodedUid = encodeURIComponent(uid)
    const query = mailQuery(mailbox, uidValidity)
    const candidates = preferOffline
      ? [
        `/api/offline/${accountId}/local-raw/${encodedUid}?${query}`,
        `/api/mail/${accountId}/raw/${encodedUid}?${query}`,
      ]
      : [
        `/api/mail/${accountId}/raw/${encodedUid}?${query}`,
        `/api/offline/${accountId}/local-raw/${encodedUid}?${query}`,
      ]

    for (const endpoint of candidates) {
      try {
        const res = await apiFetch(endpoint, { cache: 'no-store' })
        if (!res.ok) continue
        return new Uint8Array(await res.arrayBuffer())
      } catch {
      // ignore transient network errors while attempting to fetch raw bytes
      }
    }
    return null
  }, [accountId, isImported, mailbox, preferOffline, uid, uidValidity])

  const openHeadersPanel = useCallback(async () => {
    if (!mail) return
    const key = mailHeadersKey(mail, mailbox)
    setHeadersPanel({
      open: true,
      key,
      text: '',
      loading: true,
      error: '',
      copied: false,
    })

    try {
      const rawBytes = await fetchMailRawBytes()
      const rawMessage = fullMessageFromRawBytes(rawBytes)
      const text = rawMessage || buildHeaderFallback(mail, mailContent, (value) => value || '')
      setHeadersPanel((prev) => (
        prev.key === key ? { ...prev, text, loading: false, error: '' } : prev
      ))
    } catch (error) {
      const fallback = buildHeaderFallback(mail, mailContent, (value) => value || '')
      setHeadersPanel((prev) => (
        prev.key === key
          ? { ...prev, text: fallback, loading: false, error: fallback ? '' : (error?.message || t('Message source could not be loaded.')) }
          : prev
      ))
    }
  }, [t, fetchMailRawBytes, mail, mailContent, mailbox])

  const closeHeadersPanel = useCallback(() => {
    setHeadersPanel((prev) => ({ ...prev, open: false, copied: false }))
  }, [])

  const copyHeadersPanelText = useCallback(async () => {
    if (!headersPanel.text) return
    await copyTextToClipboard(headersPanel.text)
    setHeadersPanel((prev) => ({ ...prev, copied: true }))
    window.setTimeout(() => {
      setHeadersPanel((prev) => ({ ...prev, copied: false }))
    }, 1400)
  }, [headersPanel.text])

  const downloadHeadersPanelText = useCallback(() => {
    if (!headersPanel.text) return
    const binary = new TextEncoder().encode(headersPanel.text)
    triggerBrowserDownload(
      buildHeadersFileName(mail, mailContent),
      'text/plain;charset=utf-8',
      binary,
    )
  }, [headersPanel.text, mail, mailContent, triggerBrowserDownload])

  const downloadAttachmentFromBase64 = useCallback((attachment) => {
    const base64 = attachment?.data_base64
    if (!base64) {
      notify.error(t('Failed to download attachment.'))
      return
    }
    const fileName = attachment?.filename || 'attachment'
    const mimeType = attachment?.content_type || 'application/octet-stream'
    try {
      const binary = atob(base64)
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
      triggerBrowserDownload(fileName, mimeType, bytes)
    } catch (error) {
      console.error('Failed to download base64 attachment:', error)
      notify.error(t('Failed to download attachment.'))
    }
  }, [t, triggerBrowserDownload])

  const attachmentHref = useCallback((targetUid, attachmentId) => {
    if (!accountId || !mailbox || !targetUid) return ''
    const path = preferOffline
      ? `/api/offline/${accountId}/local-content/${encodeURIComponent(targetUid)}/attachments/${attachmentId}`
      : `/api/mail/${accountId}/content/${encodeURIComponent(targetUid)}/attachments/${attachmentId}`
    return `${path}?${mailQuery(mailbox, uidValidity)}`
  }, [accountId, mailbox, preferOffline, uidValidity])

  const buildQuotedBody = () => {
    const body = mailContent?.plain_body || t('(No content)')
    return [
      '',
      '',
      `${t('From:')} ${fromLine}`,
      `${t('Subject:')} ${subject}`,
      '',
      body,
    ].join('\n')
  }

  // Normal Delete moves to Trash. Only messages already in Trash/Spam (or on
  // an account without a Trash folder) are expunged, after confirmation.
  const handleDelete = async () => {
    if (isImported || !mailbox) return
    const plan = planMailDelete({ sourceMailbox: mailbox, folders, roles: mailboxRoles })
    if (plan.type === 'move') {
      if (await queueAction('move', { destination: plan.destination })) closeWindow()
      return
    }
    const confirmed = await confirmDialog(
      t('Permanently delete {{count}} messages? This cannot be undone.', { count: 1 }),
      t('Permanently delete'),
    )
    if (!confirmed) return
    if (await queueAction('delete')) closeWindow()
  }

  const handleMove = async (destination) => {
    if (isImported) return
    if (await queueAction('move', { destination })) closeWindow()
  }

  const handleReply = () => {
    if (isImported) return
    openMailto({
      to: mail?.address || '',
      subject: `Re: ${subject}`,
      body: buildQuotedBody(),
    })
  }

  const handleForward = () => {
    if (isImported) return
    openMailto({
      subject: `Fwd: ${subject}`,
      body: buildQuotedBody(),
    })
  }


  const handleApplyLabels = async () => {
    if (isImported) return
    const current = Array.isArray(mail?.labels) ? mail.labels : []
    const input = await promptDialog(t('Labels (comma separated)'), current.join(', '))
    if (!input) return
    const labels = [...current]
    for (const label of input.split(',').map((value) => value.trim()).filter(Boolean)) {
      if (labels.some((value) => value.toLowerCase() === label.toLowerCase())) continue
      if (await queueAction('label_add', { label })) labels.push(label)
    }
    patchMail({ labels })
  }

  const handleReadToggle = async () => {
    if (isImported) return
    const nextSeen = mail?.seen !== true
    readHandledRef.current = true
    if (await queueAction(nextSeen ? 'mark_read' : 'mark_unread')) patchMail({ seen: nextSeen })
  }

  const handleCreateFolderAndMove = async () => {
    const name = await promptDialog(t('New folder name'))
    if (!name) return
    const mailboxName = applyMailboxNamespace(name, getMailboxNamespacePrefix(folders, ['Folders']))
    const created = await createMailbox(mailboxName)
    if (created) {
      await handleMove(mailboxName)
    }
  }

  if (!mail || !accountId) {
    return (
      <div className="startup-router">
        <p>{t('Email data not found for this window.')}</p>
        <div className="startup-router__actions">
          <button type="button" onClick={closeWindow}>{t('Close')}</button>
        </div>
      </div>
    )
  }

  return (
    <div className="dashboard-page" style={{ height: '100vh' }}>
      <ExternalLinkPrompt
        open={!!externalLinkPromptUrl}
        url={externalLinkPromptUrl || ''}
        onCancel={closeExternalLinkPrompt}
        onSelect={onExternalLinkPromptSelect}
      />
      <div className="db-navbar">
        <button className="db-logo-btn" style={{ padding: 0, height: '40px', background: 'transparent', minWidth: '140px', border: 'none' }}>
          <img src="/img/logo/guvercin-righttext-background.svg" alt="guvercin" style={{ height: '100%', width: 'auto', display: 'block' }} />
        </button>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
          <button className="db-icon-btn" title={t('Close')} onClick={closeWindow}><img src="/img/icons/close.svg" className="svg-icon-inline" alt={t('close')}/></button>
        </div>
      </div>

      <div className="db-section-area">
        <div className="db-right-panel" style={{ flex: 1 }}>
          <div className="db-submenu db-submenu--icon_text_small">
            <div className="db-submenu-scroll" ref={submenuScrollRef}>
            <ul>
              <li>
                <button className="db-submenu-main-btn" type="button" disabled={isImported} onClick={handleDelete}>
                  <span className="db-submenu-main-btn__icon"><img src="/img/icons/recycle-bin.svg" className="svg-icon-inline" alt={t('Delete')}/></span>
                  <span className="db-submenu-main-btn__text">{t('Delete')}</span>
                </button>
              </li>
              <li>
                <button className="db-submenu-main-btn" type="button" disabled={isImported} onClick={() => handleMove(resolveTrashMailbox(folders, mailboxRoles) || 'Trash')}>
                  <span className="db-submenu-main-btn__icon"><img src="/img/icons/move-to-folder.svg" className="svg-icon-inline" alt={t('Move to Trash')}/></span>
                  <span className="db-submenu-main-btn__text">{t('Move to Trash')}</span>
                </button>
              </li>
              <li>
                <button className="db-submenu-main-btn" type="button" disabled={isImported} onClick={() => handleMove('Archive')}>
                  <span className="db-submenu-main-btn__icon"><img src="/img/icons/archive.svg" className="svg-icon-inline" alt={t('Archive')}/></span>
                  <span className="db-submenu-main-btn__text">{t('Archive')}</span>
                </button>
              </li>
              <li>
                <button className="db-submenu-main-btn" type="button" disabled={isImported} onClick={handleReply}>
                  <span className="db-submenu-main-btn__icon"><img src="/img/icons/reply.svg" className="svg-icon-inline" alt={t('Reply')}/></span>
                  <span className="db-submenu-main-btn__text">{t('Reply')}</span>
                </button>
              </li>
              <li>
                <button className="db-submenu-main-btn" type="button" disabled={isImported} onClick={handleForward}>
                  <span className="db-submenu-main-btn__icon"><img src="/img/icons/forward.svg" className="svg-icon-inline" alt={t('Forward')}/></span>
                  <span className="db-submenu-main-btn__text">{t('Forward')}</span>
                </button>
              </li>

              <li className="db-submenu-menu-wrap" ref={moveMenuRef}>
                <button
                  type="button"
                  disabled={isImported}
                  className={`db-submenu-main-btn ${isMoveMenuOpen ? 'submenu-open' : ''}`.trim()}
                  onClick={() => setIsMoveMenuOpen((prev) => !prev)}
                >
                  <span className="db-submenu-main-btn__icon"><img src="/img/icons/folder.svg" className="svg-icon-inline" alt={t('Move')}/></span>
                  <span className="db-submenu-main-btn__text">{t('Move')}</span>
                </button>
                {isMoveMenuOpen && (
                  <div 
                    className="db-submenu-popover" 
                    style={movePopoverStyle || undefined}
                    onWheel={(e) => e.stopPropagation()}
                  >
                    {moveFolderOptions.map((folder) => (
                      <button key={folder} type="button" className="db-submenu-popover__item" onClick={() => handleMove(folder)}>
                        {folder}
                      </button>
                    ))}
                    <div className="db-submenu-popover__divider" />
                    <button type="button" className="db-submenu-popover__item" onClick={handleCreateFolderAndMove}>
                      {t('+ New Folder')}
                    </button>
                  </div>
                )}
              </li>

              <li>
                <button className="db-submenu-main-btn" type="button" disabled={isImported} onClick={handleApplyLabels}>
                  <span className="db-submenu-main-btn__icon"><img src="/img/icons/label.svg" className="svg-icon-inline" alt={t('Labels')}/></span>
                  <span className="db-submenu-main-btn__text">{t('Labels')}</span>
                </button>
              </li>

              <li>
                <button className="db-submenu-main-btn" type="button" disabled={isImported} onClick={handleReadToggle}>
                  <span className="db-submenu-main-btn__icon"><img src="/img/icons/read.svg" className="svg-icon-inline" alt={t('Read/Unread')}/></span>
                  <span className="db-submenu-main-btn__text">{readToggleLabel}</span>
                </button>
              </li>

              <li>
                <button className="db-submenu-main-btn" type="button" onClick={openHeadersPanel}>
                  <span className="db-submenu-main-btn__icon"><img src="/img/icons/mail.svg" className="svg-icon-inline" alt={t('Source')}/></span>
                  <span className="db-submenu-main-btn__text">{t('Source')}</span>
                </button>
              </li>
            </ul>
            </div>
          </div>
          {loading ? (
            <div className="db-loading" style={{ paddingTop: 60 }}>
              <div className="db-spinner" />
              {t('Loading content...')}
            </div>
          ) : error ? (
            <div className="db-empty-state">
              <div className="db-empty-icon"></div>
              <div className="db-empty-text">{error}</div>
            </div>
          ) : (
            <div className="db-mail-content" style={readingSettings.style}>
                <MailReadingControls settings={readingSettings} />
              <div className="db-mail-content-header">
                <div className="db-mail-content-subject">{subject}</div>
              </div>
              {headersPanel.open && headersPanel.key === mailHeadersKey(mail, mailbox) && (
                <MailHeadersPanel
                  text={headersPanel.text}
                  loading={headersPanel.loading}
                  error={headersPanel.error}
                  copied={headersPanel.copied}
                  onCopy={copyHeadersPanelText}
                  onDownload={downloadHeadersPanelText}
                  onClose={closeHeadersPanel}
                />
              )}
              <div className="db-mail-meta"><strong>{t('From:')}</strong> {fromLine}</div>
              <MailAuthBanner authStatus={mailContent?.auth_status} />
              <ListUnsubscribeBanner key={mailContent?.id} unsubscribe={mailContent?.list_unsubscribe} />
              <hr className="db-mail-divider" />
              {mailContent?.html_body ? (
                <div className="db-mail-body-html">
                  <iframe
                    key={mail?.id}
                    ref={iframeRef}
                    title={t('Message content')}
                    sandbox="allow-same-origin"
                    srcDoc={sanitizeMailHtml(mailContent.html_body, {
                      ...getMailSanitizeOptions(accountId, t),
                      ...mailImageScope,
                    })}
                    onLoad={handleIframeLoad}
                  />
                </div>
              ) : (
                <div className="db-mail-body">{mailContent?.plain_body || t('(No content)')}</div>
              )}
              {mailContent?.attachments?.length > 0 && (
                <div className="db-attachments">
                  <div className="db-attachments__header">{t('Attachments ({{total}})', { total: mailContent.attachments.length })}</div>
                  <ul className="db-attachments__list">
                    {mailContent.attachments.map((at) => (
                      <li key={at.id} className="db-attachments__item">
                        <div className="db-attachments__info">
                          <span className="db-attachments__name">{at.filename}</span>
                          <span className="db-attachments__meta">{at.content_type} · {formatBytes(at.size)}</span>
                        </div>
                        <OfficeAttachmentPreview name={at.filename} base64={at.data_base64} href={isImported ? undefined : (attachmentHref(attachmentUid, at.id) || undefined)} />
                        <CalendarInvitation attachment={at} href={isImported ? undefined : (attachmentHref(attachmentUid, at.id) || undefined)} accountId={accountId} email={data?.accountEmail} />
                        {isImported || at.data_base64 ? (
                          <button
                            type="button"
                            className="db-attachments__link"
                            onClick={() => downloadAttachmentFromBase64(at)}
                          >
                            {t('Download')}
                          </button>
                        ) : (
                          <button type="button"
                            className="db-attachments__link"
                            onClick={() => {
                              const href = attachmentHref(attachmentUid, at.id)
                              if (!href) {
                                notify.error(t('Failed to download attachment.'))
                                return
                              }
                              downloadApiFile(href, at.filename).catch((error) => {
                                console.error('Failed to download attachment:', error)
                                notify.error(t('Failed to download attachment.'))
                              })
                            }}
                          >
                            {t('Download')}
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
