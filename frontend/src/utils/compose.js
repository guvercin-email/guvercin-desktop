import {
  htmlToPlainText,
  sanitizeComposeHtml,
  seedHtmlFromPlainText,
} from './composeHtml.js'

const RECIPIENT_SPLIT_RE = /[,\n;]+/
const SIMPLE_EMAIL_RE = /^[^\s@<>(),;]+@[^\s@<>(),;]+\.[^\s@<>(),;]+$/

function normalizeAttachment(attachment = {}) {
  const fileName = typeof attachment?.name === 'string' && attachment.name.trim()
    ? attachment.name.trim()
    : typeof attachment?.filename === 'string'
      ? attachment.filename.trim()
      : ''

  const disposition = attachment?.disposition === 'inline' ? 'inline' : 'attachment'
  const source = attachment?.source === 'html-inline' ? 'html-inline' : 'manual'

  return {
    id: typeof attachment?.id === 'string' && attachment.id.trim()
      ? attachment.id
      : `attachment-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name: fileName || 'attachment',
    mimeType: typeof attachment?.mimeType === 'string' && attachment.mimeType.trim()
      ? attachment.mimeType.trim()
      : typeof attachment?.content_type === 'string' && attachment.content_type.trim()
        ? attachment.content_type.trim()
        : 'application/octet-stream',
    size: Number.isFinite(attachment?.size) ? Number(attachment.size) : 0,
    base64: typeof attachment?.base64 === 'string'
      ? attachment.base64
      : typeof attachment?.data_base64 === 'string'
        ? attachment.data_base64
        : '',
    disposition,
    ...(attachment?.strippedFromRecovery === true ? { strippedFromRecovery: true } : {}),
    contentId: typeof attachment?.contentId === 'string' && attachment.contentId.trim()
      ? attachment.contentId.trim()
      : typeof attachment?.content_id === 'string' && attachment.content_id.trim()
        ? attachment.content_id.trim()
        : undefined,
    source,
  }
}

function normalizeRecipientToken(value) {
  const trimmed = `${value || ''}`
    .trim()
    .replace(/^[,\s;]+|[,\s;]+$/g, '')

  if (!trimmed) return ''

  const angleMatch = trimmed.match(/<([^<>]+)>/)
  if (angleMatch?.[1]) {
    return angleMatch[1].trim()
  }

  return trimmed
}

function scanRecipientList(value) {
  const parts = []
  let current = ''
  let inQuote = false
  let angleDepth = 0
  let escaped = false
  for (const ch of `${value || ''}`) {
    if (escaped) {
      escaped = false
    } else if (inQuote && ch === '\\') {
      escaped = true
    } else if (ch === '"' && angleDepth === 0) {
      inQuote = !inQuote
    } else if (!inQuote && ch === '<') {
      angleDepth += 1
    } else if (!inQuote && ch === '>' && angleDepth > 0) {
      angleDepth -= 1
    } else if (!inQuote && angleDepth === 0 && (ch === ',' || ch === ';' || ch === '\n')) {
      parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  parts.push(current)
  return { parts, open: inQuote || angleDepth > 0 }
}

// Split an address list on `,` `;` and newlines, but not inside a quoted
// display name or an angle-bracket address, so `"Doe, Jane" <j@x.com>` stays
// one recipient. Unbalanced input falls back to a plain split.
export function splitRecipientList(value) {
  const { parts, open } = scanRecipientList(value)
  const list = open ? `${value || ''}`.split(RECIPIENT_SPLIT_RE) : parts
  return list.map((part) => part.trim()).filter(Boolean)
}

// True while the user is still inside a quoted display name or an `<…>`
// address, where a typed comma or space belongs to the recipient.
export function hasOpenRecipientToken(value) {
  return scanRecipientList(value).open
}

const QUOTED_NAME_ONLY_RE = /^\s*"(?:[^"\\]|\\.)*"\s*$/

// Whether typing `value` into a recipient input should turn it into chips:
// it ends in a separator or a space, and is not still a quoted display name
// or `<…>` address waiting for the rest of the recipient.
export function shouldCommitRecipientDraft(value) {
  const text = `${value || ''}`
  if (!/[,;\s]$/.test(text) || hasOpenRecipientToken(text)) return false
  return /[,;\n]$/.test(text) || !QUOTED_NAME_ONLY_RE.test(text)
}

export function normalizeComposeRecipients(value) {
  const rawList = Array.isArray(value)
    ? value
    : splitRecipientList(value)

  const seen = new Set()
  const normalized = []
  rawList.forEach((entry) => {
    const token = normalizeRecipientToken(entry)
    const key = token.toLowerCase()
    if (!token || seen.has(key)) return
    seen.add(key)
    normalized.push(token)
  })
  return normalized
}

export function composeRecipientsToString(recipients) {
  return normalizeComposeRecipients(recipients).join(', ')
}

export function parseComposeRecipients(value) {
  return normalizeComposeRecipients(value)
}

export function normalizeRecipientForSend(value) {
  const normalized = normalizeRecipientToken(value)
  if (!normalized || !SIMPLE_EMAIL_RE.test(normalized)) {
    throw new Error(`Invalid email address: "${value || ''}"`)
  }
  return normalized
}

function validateComposeRecipientList(value) {
  return normalizeComposeRecipients(value).map((entry) => normalizeRecipientForSend(entry))
}

// Unsaved drafts have no server id. Keep a per-draft key across local
// spreads and normalization, without persisting it in recovery or send JSON.
export const editorDraftKey = Symbol('editorDraftKey')
let nextEditorDraftKey = 0

export function normalizeComposeDraft(draft = {}) {
  const legacyBody = typeof draft?.body === 'string' ? draft.body : ''
  const plainBody = typeof draft?.plainBody === 'string' ? draft.plainBody : legacyBody
  const htmlBody = typeof draft?.htmlBody === 'string' ? draft.htmlBody : ''
  const format = draft?.format === 'html' ? 'html' : 'plain'
  // 'rich' = WYSIWYG surface, 'edit' = raw HTML source, 'preview' = rendered.
  // Preserve 'rich' so a formatting action in the WYSIWYG editor doesn't get
  // rewritten to the source view on the next draft normalization.
  const htmlMode = draft?.htmlMode === 'preview' || draft?.htmlMode === 'rich' ? draft.htmlMode : 'edit'
  const toRecipients = normalizeComposeRecipients(draft?.toRecipients ?? draft?.to)
  const ccRecipients = normalizeComposeRecipients(draft?.ccRecipients ?? draft?.cc)
  const bccRecipients = normalizeComposeRecipients(draft?.bccRecipients ?? draft?.bcc)

  const normalizeUid = (value) => {
    if (typeof value === 'string') return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
    return ''
  }

  const normalizedValidity = (value) => Number.isInteger(value) && value > 0
    ? { uidValidity: value }
    : {}

  const forwardTargets = Array.isArray(draft?.forwardTargets)
    ? draft.forwardTargets
      .map((target) => ({
        uid: normalizeUid(target?.uid),
        ...normalizedValidity(target?.uidValidity),
        mailbox: typeof target?.mailbox === 'string' ? target.mailbox.trim() : '',
        from: typeof target?.from === 'string' ? target.from : '',
        subject: typeof target?.subject === 'string' ? target.subject : '',
        date: typeof target?.date === 'string' ? target.date : '',
      }))
      .filter((target) => target.uid && target.mailbox)
    : []
  const forwardOptions = forwardTargets.length > 0
    ? {
      subjectPrefix: typeof draft?.forwardOptions?.subjectPrefix === 'string' && draft.forwardOptions.subjectPrefix.trim()
        ? draft.forwardOptions.subjectPrefix.trim()
        : 'Fwd:',
      forwardStyle: typeof draft?.forwardOptions?.forwardStyle === 'string'
        && ['copy', 'eml'].includes(draft.forwardOptions.forwardStyle.trim().toLowerCase())
        ? draft.forwardOptions.forwardStyle.trim().toLowerCase()
        : 'copy',
    }
    : null

  const extraHeaders = Array.isArray(draft?.extraHeaders)
    ? draft.extraHeaders
      .map((h) => ({
        name: typeof h?.name === 'string' ? h.name.trim() : '',
        value: typeof h?.value === 'string' ? h.value.trim() : '',
      }))
      .filter((h) => h.name && h.value)
    : []

  const replyContext = draft?.replyContext && typeof draft.replyContext === 'object'
    ? {
      uid: normalizeUid(draft.replyContext.uid),
      ...normalizedValidity(draft.replyContext.uidValidity),
      mailbox: typeof draft.replyContext.mailbox === 'string' ? draft.replyContext.mailbox.trim() : '',
      ...(typeof draft.replyContext.messageId === 'string' && draft.replyContext.messageId.trim()
        ? { messageId: draft.replyContext.messageId.trim() }
        : {}),
      ...(typeof draft.replyContext.references === 'string' && draft.replyContext.references.trim()
        ? { references: draft.replyContext.references.trim() }
        : {}),
    }
    : null

  const bulkReplyTargets = Array.isArray(draft?.bulkReplyTargets)
    ? draft.bulkReplyTargets
      .map((target) => ({
        uid: normalizeUid(target?.uid),
        ...normalizedValidity(target?.uidValidity),
        mailbox: typeof target?.mailbox === 'string' ? target.mailbox.trim() : '',
        subject: typeof target?.subject === 'string' ? target.subject : '',
        address: typeof target?.address === 'string' ? target.address : '',
        recipientTo: typeof target?.recipientTo === 'string' ? target.recipientTo : '',
        cc: typeof target?.cc === 'string' ? target.cc : '',
        date: typeof target?.date === 'string' ? target.date : '',
        messageId: typeof target?.messageId === 'string' ? target.messageId.trim() : '',
        references: typeof target?.references === 'string' ? target.references.trim() : '',
        quote: typeof target?.quote === 'string' ? target.quote : '',
      }))
      .filter((target) => target.uid && target.mailbox)
    : []

  const bulkReplyOptions = bulkReplyTargets.length > 0
    ? {
      mode: draft?.bulkReplyOptions?.mode === 'reply_all' ? 'reply_all' : 'reply',
      includeQuote: draft?.bulkReplyOptions?.includeQuote !== false,
    }
    : null

  return {
    [editorDraftKey]: draft?.[editorDraftKey] ?? ++nextEditorDraftKey,
    to: composeRecipientsToString(toRecipients),
    cc: composeRecipientsToString(ccRecipients),
    bcc: composeRecipientsToString(bccRecipients),
    toRecipients,
    ccRecipients,
    bccRecipients,
    subject: typeof draft?.subject === 'string' ? draft.subject : '',
    requestDeliveryReceipt: draft?.requestDeliveryReceipt === true,
    requestReadReceipt: draft?.requestReadReceipt === true,
    scheduledSendAt: typeof draft?.scheduledSendAt === 'string' ? draft.scheduledSendAt : '',
    from: typeof draft?.from === 'string' ? draft.from : '',
    plainBody,
    htmlBody,
    format,
    htmlMode,
    attachments: Array.isArray(draft?.attachments) ? draft.attachments.map(normalizeAttachment) : [],
    htmlSeededFromPlain: Boolean(draft?.htmlSeededFromPlain),
    showCc: Boolean(draft?.showCc || ccRecipients.length > 0),
    showBcc: Boolean(draft?.showBcc || bccRecipients.length > 0),
    draftMailbox: typeof draft?.draftMailbox === 'string' ? draft.draftMailbox : undefined,
    draftUidValidity: normalizedValidity(draft?.draftUidValidity).uidValidity,
    draftId: typeof draft?.draftId === 'string' && draft.draftId.trim() ? draft.draftId.trim() : undefined,
    source: typeof draft?.source === 'string' && draft.source.trim() ? draft.source.trim() : 'new',
    syncId: typeof draft?.syncId === 'string' ? draft.syncId : undefined,
    composeSurface: draft?.composeSurface === 'window' || draft?.composeSurface === 'tab' ? draft.composeSurface : 'inline',
    pendingSendNoticeId: Number.isFinite(draft?.pendingSendNoticeId) ? Number(draft.pendingSendNoticeId) : null,
    restorableSource: draft?.restorableSource || null,
    // Idempotency key of this compose session's send; a retry reuses it.
    ...(typeof draft?.submissionId === 'string' && draft.submissionId.trim()
      ? { submissionId: draft.submissionId.trim() }
      : {}),
    ...(draft?.autoIdentity && { autoIdentity: draft.autoIdentity }),
    forwardTargets,
    forwardOptions,
    extraHeaders,
    replyContext: replyContext?.uid && replyContext?.mailbox ? replyContext : null,
    bulkReplyTargets,
    bulkReplyOptions,
  }
}

// `t` translates the fallback labels; the subject is shown as typed.
export function getComposeTitle(draft, t = (label) => label) {
  const bulkReplyCount = Array.isArray(draft?.bulkReplyTargets) ? draft.bulkReplyTargets.length : 0
  if (bulkReplyCount > 0) {
    return bulkReplyCount === 1 ? t('Reply') : `${t('Reply')} (${bulkReplyCount})`
  }
  const forwardCount = Array.isArray(draft?.forwardTargets) ? draft.forwardTargets.length : 0
  if (forwardCount > 0) {
    return forwardCount === 1 ? t('Forward') : `${t('Forward')} (${forwardCount})`
  }
  const subject = `${draft?.subject || ''}`.trim()
  return subject || t('New message')
}

function getComposePayloadAttachments(attachments) {
  const missing = attachments.find((attachment) => attachment.strippedFromRecovery && !attachment.base64)
  if (missing) {
    throw new Error(`Reattach or remove "${missing.name}". Its contents were unavailable in the recovered draft.`)
  }
  return attachments
    .filter((attachment) => attachment.base64 && attachment.name)
    .map((attachment) => ({
      filename: attachment.name,
      content_type: attachment.mimeType,
      data_base64: attachment.base64,
      disposition: attachment.disposition,
      content_id: attachment.contentId || null,
    }))
}

function buildComposePayload(draft = {}, fromAddress = '') {
  const normalized = normalizeComposeDraft(draft)
  const to = validateComposeRecipientList(normalized.toRecipients)
  const cc = validateComposeRecipientList(normalized.ccRecipients)
  const bcc = validateComposeRecipientList(normalized.bccRecipients)

  const bodyHtml = normalized.format === 'html'
    ? sanitizeComposeHtml(normalized.htmlBody)
    : ''
  const plainBody = normalized.format === 'html'
    ? htmlToPlainText(bodyHtml)
    : normalized.plainBody.trim()

  return {
    from: normalized.from || fromAddress || '',
    to,
    cc,
    bcc,
    subject: normalized.subject || '',
    format: normalized.format,
    body_text: plainBody,
    body_html: bodyHtml,
    ...(normalized.requestDeliveryReceipt ? { request_delivery_receipt: true } : {}),
    ...(normalized.requestReadReceipt ? { request_read_receipt: true } : {}),
    ...(normalized.scheduledSendAt ? { scheduled_send_at: normalized.scheduledSendAt } : {}),
    attachments: getComposePayloadAttachments(normalized.attachments),
  }
}

export function parseComposeBody(draft = {}, fromAddress = '') {
  return buildComposePayload(draft, fromAddress)
}

export function buildDraftSavePayload(draft = {}, fromAddress = '') {
  const normalized = normalizeComposeDraft(draft)
  const bodyHtml = normalized.format === 'html'
    ? sanitizeComposeHtml(normalized.htmlBody)
    : ''
  const plainBody = normalized.format === 'html'
    ? htmlToPlainText(bodyHtml)
    : normalized.plainBody.trim()

  return {
    from: normalized.from || fromAddress || '',
    to: normalizeComposeRecipients(normalized.toRecipients),
    cc: normalizeComposeRecipients(normalized.ccRecipients),
    bcc: normalizeComposeRecipients(normalized.bccRecipients),
    subject: normalized.subject || '',
    format: normalized.format,
    body_text: plainBody,
    body_html: bodyHtml,
    attachments: getComposePayloadAttachments(normalized.attachments),
    draft_id: normalized.draftId || null,
    // Reply/forward context rides along with the save request; the server's
    // draft format does not carry it, so it is also kept locally per draft id
    // (see rememberDraftMessageContext) and restored when the draft reopens.
    ...(extractDraftMessageContext(normalized) ? { message_context: extractDraftMessageContext(normalized) } : {}),
    draft_send_options: {
      scheduled_send_at: normalized.scheduledSendAt || null,
      request_read_receipt: normalized.requestReadReceipt,
      request_delivery_receipt: normalized.requestDeliveryReceipt,
    },
  }
}

export function isComposeDraftDirty(draft = {}) {
  const normalized = normalizeComposeDraft(draft)
  return (
    normalized.toRecipients.length > 0 ||
    normalized.ccRecipients.length > 0 ||
    normalized.bccRecipients.length > 0 ||
    normalized.subject.trim() !== '' ||
    normalized.scheduledSendAt !== '' ||
    normalized.requestReadReceipt ||
    normalized.requestDeliveryReceipt ||
    normalized.plainBody.trim() !== '' ||
    normalized.htmlBody.trim() !== '' ||
    normalized.attachments.length > 0
  )
}

function stableAttachmentSignature(attachment = {}) {
  return {
    name: `${attachment?.name || ''}`.trim(),
    mimeType: `${attachment?.mimeType || ''}`.trim(),
    base64: `${attachment?.base64 || ''}`,
    disposition: attachment?.disposition === 'inline' ? 'inline' : 'attachment',
    contentId: typeof attachment?.contentId === 'string' && attachment.contentId.trim()
      ? attachment.contentId.trim()
      : null,
  }
}

function composeDraftSignature(draft = {}) {
  const normalized = normalizeComposeDraft(draft)
  const attachments = (normalized.attachments || [])
    .map(stableAttachmentSignature)
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))

  return {
    forwardTargets: (normalized.forwardTargets || []).map((target) => ({ uid: target.uid, mailbox: target.mailbox })),
    forwardOptions: normalized.forwardOptions || null,
    format: normalized.format,
    from: normalized.from,
    scheduledSendAt: normalized.scheduledSendAt,
    requestReadReceipt: normalized.requestReadReceipt,
    requestDeliveryReceipt: normalized.requestDeliveryReceipt,
    toRecipients: normalized.toRecipients,
    ccRecipients: normalized.ccRecipients,
    bccRecipients: normalized.bccRecipients,
    subject: `${normalized.subject || ''}`.trim(),
    plainBody: `${normalized.plainBody || ''}`.trim(),
    htmlBody: `${normalized.htmlBody || ''}`.trim(),
    attachments,
  }
}

export function isComposeDraftModified(draft = {}, baselineDraft = {}) {
  // Compare stable content only (ignores view state like htmlMode/composeSurface).
  return JSON.stringify(composeDraftSignature(draft)) !== JSON.stringify(composeDraftSignature(
    // What was filled in automatically is not a change the writer made.
    { ...baselineDraft, ...draft?.autoIdentity },
  ))
}

export function ensureHtmlDraftSeed(draft = {}) {
  const normalized = normalizeComposeDraft(draft)
  if (normalized.htmlBody.trim()) {
    return normalized
  }

  return {
    ...normalized,
    htmlBody: seedHtmlFromPlainText(normalized.plainBody),
    htmlSeededFromPlain: true,
  }
}

export function closeLinkedDraftEditors(accountId, syncId) {
  if (!accountId || !syncId || typeof BroadcastChannel !== 'function') return
  const channel = new BroadcastChannel(`guvercin-compose-${accountId}`)
  channel.postMessage({ type: 'close', syncId })
  channel.close()
}

// ---------------------------------------------------------------------------
// Reply/forward context of saved drafts.
//
// A saved draft is an RFC 822 message in the Drafts mailbox; the server builds
// it from the visible fields only, so reopening a reply loses In-Reply-To /
// References and the answered-flag target, and a forward loses the original
// message it forwards (its body and attachments are attached at send time from
// the source uid). The context is stored locally keyed by the saved draft id
// and merged back when the draft is opened again.
// ---------------------------------------------------------------------------

const DRAFT_CONTEXT_PREFIX = 'compose_draft_context_'
const DRAFT_CONTEXT_MAX_ENTRIES = 300
const DRAFT_CONTEXT_MAX_AGE_MS = 180 * 86400000

export function extractDraftMessageContext(draft = {}) {
  const normalized = normalizeComposeDraft(draft)
  const context = {}
  if (normalized.replyContext) context.replyContext = normalized.replyContext
  if (normalized.extraHeaders.length > 0) context.extraHeaders = normalized.extraHeaders
  if (normalized.forwardTargets.length > 0) {
    context.forwardTargets = normalized.forwardTargets
    context.forwardOptions = normalized.forwardOptions
  }
  if (normalized.bulkReplyTargets.length > 0) {
    context.bulkReplyTargets = normalized.bulkReplyTargets
    context.bulkReplyOptions = normalized.bulkReplyOptions
  }
  if (Object.keys(context).length === 0) return null
  const kind = normalized.forwardTargets.length > 0
    ? 'forward'
    : (normalized.source === 'reply' || normalized.source === 'forward' ? normalized.source : 'reply')
  return { kind, ...context }
}

export function applyDraftMessageContext(draft = {}, context = null) {
  if (!context || typeof context !== 'object') return normalizeComposeDraft(draft)
  const base = draft && typeof draft === 'object' ? draft : {}
  return normalizeComposeDraft({
    ...base,
    replyContext: base.replyContext || context.replyContext || null,
    extraHeaders: Array.isArray(base.extraHeaders) && base.extraHeaders.length > 0
      ? base.extraHeaders
      : context.extraHeaders,
    forwardTargets: Array.isArray(base.forwardTargets) && base.forwardTargets.length > 0
      ? base.forwardTargets
      : context.forwardTargets,
    forwardOptions: base.forwardOptions || context.forwardOptions,
    bulkReplyTargets: Array.isArray(base.bulkReplyTargets) && base.bulkReplyTargets.length > 0
      ? base.bulkReplyTargets
      : context.bulkReplyTargets,
    bulkReplyOptions: base.bulkReplyOptions || context.bulkReplyOptions,
  })
}

function getDefaultStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

function readDraftContextMap(storage, accountId) {
  if (!storage || accountId === null || accountId === undefined || accountId === '') return null
  try {
    const parsed = JSON.parse(storage.getItem(`${DRAFT_CONTEXT_PREFIX}${accountId}`) || '{}')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function writeDraftContextMap(storage, accountId, map, now) {
  const entries = Object.entries(map)
    .filter(([, entry]) => entry?.context && now - Number(entry.savedAt || 0) < DRAFT_CONTEXT_MAX_AGE_MS)
    .sort((a, b) => Number(b[1].savedAt || 0) - Number(a[1].savedAt || 0))
    .slice(0, DRAFT_CONTEXT_MAX_ENTRIES)
  const key = `${DRAFT_CONTEXT_PREFIX}${accountId}`
  if (entries.length === 0) storage.removeItem(key)
  else storage.setItem(key, JSON.stringify(Object.fromEntries(entries)))
}

// Record the reply/forward context for a draft the server just saved under
// `draftId`. A re-save gets a new id, so the entry of `previousDraftId` moves.
export function rememberDraftMessageContext({
  accountId,
  draftId,
  previousDraftId = null,
  draft,
  storage = getDefaultStorage(),
  now = Date.now(),
} = {}) {
  const map = readDraftContextMap(storage, accountId)
  const id = `${draftId || ''}`.trim()
  if (!map || !id) return false
  const context = extractDraftMessageContext(draft)
  const previous = `${previousDraftId || ''}`.trim()
  if (previous && previous !== id) delete map[previous]
  if (context) map[id] = { savedAt: now, context }
  else delete map[id]
  try {
    writeDraftContextMap(storage, accountId, map, now)
    return true
  } catch {
    return false
  }
}

export function recallDraftMessageContext({ accountId, draftId, storage = getDefaultStorage() } = {}) {
  const map = readDraftContextMap(storage, accountId)
  const id = `${draftId || ''}`.trim()
  if (!map || !id) return null
  const entry = map[id]
  return entry?.context && typeof entry.context === 'object' ? entry.context : null
}

// ---------------------------------------------------------------------------
// Detached compose windows: bind the sending account once, when the window
// receives its payload. Later renders must never fall back to whatever account
// the main window happens to have active at that moment.
// ---------------------------------------------------------------------------

export function bindDetachedComposeAccount(composeData, savedAccount = {}) {
  const data = composeData && typeof composeData === 'object' ? composeData : {}
  const hasId = data.accountId !== null && data.accountId !== undefined && `${data.accountId}` !== ''
  const accountId = hasId
    ? data.accountId
    : (savedAccount?.id !== null && savedAccount?.id !== undefined && `${savedAccount.id}` !== '' ? savedAccount.id : null)
  const accountEmail = `${data.accountEmail || ''}`.trim()
    || (hasId ? '' : `${savedAccount?.email || ''}`.trim())
  return {
    ...data,
    accountId,
    accountEmail,
    accountBound: accountId !== null,
  }
}

export function detachedComposeRecoveryKey(accountId) {
  return `compose_recovery_${accountId ?? 'default'}_detached`
}

// Emitted by a detached compose window once it has loaded and applied its
// draft payload. The opener only lets go of its own copy of the draft after it.
export const COMPOSE_WINDOW_ACK_EVENT = 'compose-window:payload-received'

export function createComposeWindowLabel(random = () => (
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
)) {
  return `compose-${random()}`
}

// Starts listening for payload-receipt acks *before* the window is opened, so
// a fast window cannot ack before anyone listens. `waitFor(label)` resolves
// true once the window with that label confirmed, or false after the timeout.
export async function listenForComposeWindowAck(listen, { timeoutMs = 15000 } = {}) {
  const received = new Set()
  const waiters = new Map()
  const unlisten = await listen(COMPOSE_WINDOW_ACK_EVENT, (event) => {
    const label = typeof event?.payload?.label === 'string' ? event.payload.label : ''
    if (!label) return
    received.add(label)
    const resolve = waiters.get(label)
    if (resolve) resolve(true)
  })
  const stop = () => {
    if (typeof unlisten === 'function') unlisten()
  }
  return {
    waitFor(label) {
      if (received.has(label)) return Promise.resolve(true)
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          waiters.delete(label)
          resolve(false)
        }, timeoutMs)
        waiters.set(label, (value) => {
          clearTimeout(timer)
          waiters.delete(label)
          resolve(value)
        })
      })
    },
    stop,
  }
}

// Quick picks for "Send later": tomorrow and next Monday, both at 08:00
// local time. Monday is left out when it is tomorrow anyway.
export function sendLaterPresets(now = new Date()) {
  const morning = (days) => {
    const date = new Date(now)
    date.setDate(date.getDate() + days)
    date.setHours(8, 0, 0, 0)
    return date
  }
  const daysToMonday = ((8 - now.getDay()) % 7) || 7
  const presets = [{ key: 'tomorrow', label: 'Tomorrow', date: morning(1) }]
  if (daysToMonday > 1) presets.push({ key: 'monday', label: 'Monday', date: morning(daysToMonday) })
  return presets
}
