// A fetch-level stand-in for the Rust backend.
//
// `installMockApi()` wraps window.fetch and answers anything under /api/ from
// the in-memory store, passing everything else through. Intercepting at fetch
// rather than inside the app means not one component, hook or util had to
// change: the UI still believes it is talking to a real server.
//
// Response shapes mirror rust-backend exactly — see mail_models.rs, models.rs
// and the *_routes.rs handlers.

import { store, newId } from './store.js'
import { STARRED_MAILBOX, previewSnippet } from './data.js'
import { registerSecurityRoutes } from './security.js'
import { registerWorkflowRoutes } from './workflows.js'
import { registerSubscriptionRoutes } from './subscriptions.js'
import { naiveMsLocal } from '../utils/calendarApi.js'

const LATENCY_MS = 90

const delay = (ms) => new Promise((r) => setTimeout(r, ms))

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

const text = (body, status = 200) =>
  new Response(body, { status, headers: { 'Content-Type': 'text/plain' } })

const ok = () => json({ status: 'ok' })
const notFound = (message = 'Not found') => json({ status: 'error', message }, 404)

// ── Mail helpers ──

const isStarredView = (mailbox) => (mailbox || '').trim().toLowerCase() === STARRED_MAILBOX.toLowerCase()

// Mail in `mailbox`, newest first. "Starred" is a saved view over flagged mail
// rather than a folder of its own, which is how the real backend presents it.
function mailsIn(mailbox) {
  const target = (mailbox || '').trim()
  const rows = isStarredView(target)
    ? store.mails.filter((m) => m.preview.flagged && m.mailbox !== 'Trash')
    : store.mails.filter((m) => m.mailbox.toLowerCase() === target.toLowerCase())
  return rows.sort((a, b) => new Date(b.preview.date) - new Date(a.preview.date))
}

const findMail = (uid, mailbox) => store.mails.find((mail) => mail.preview.id === String(uid) && (
  !mailbox || mailbox === mail.mailbox || isStarredView(mailbox)
))

function sendDueMessages() {
  const now = Date.now()
  store.scheduled = store.scheduled.filter(({ payload, scheduled_at }) => {
    if (Date.parse(scheduled_at) > now) return true
    store.mails.push(messageFromCompose(payload, 'Sent'))
    return false
  })
}

function mailboxCounts() {
  const counts = {}
  for (const mailbox of store.mailboxes) {
    const rows = mailsIn(mailbox)
    counts[mailbox] = {
      total: rows.length,
      unread: rows.filter((m) => !m.preview.seen).length,
    }
  }
  return counts
}

// Turn a compose payload into a message that shows up in Sent (or Drafts).
function messageFromCompose(payload, mailbox) {
  const uid = String(newId() + 90000)
  const recipients = [...(payload.to || []), ...(payload.cc || [])]
  const html = payload.body_html || `<div style="white-space:pre-wrap">${escapeHtml(payload.body_text || '')}</div>`
  const date = new Date().toISOString()
  const reply = payload.post_send?.mark_answered
  const parent = reply ? findMail(reply.uid, reply.mailbox)?.preview : null
  const attachments = (payload.attachments || []).map((file, i) => {
    const id = `${uid}-${i}`
    if (file.data_base64) store.attachmentData.set(id, file.data_base64)
    return { id, filename: file.filename, content_type: file.content_type || 'application/octet-stream',
      size: Math.floor(((file.data_base64 || '').replace(/=+$/, '').length * 3) / 4), is_inline: false }
  })
  return {
    mailbox,
    preview: {
      id: uid,
      uid_validity: 1,
      message_id: `<${uid}.demo@guvercin.app>`,
      in_reply_to: parent?.message_id || '',
      references: [parent?.references, parent?.message_id].filter(Boolean).join(' '),
      name: store.account.display_name || '',
      address: payload.from || store.account.email_address,
      subject: payload.subject || '(no subject)',
      date,
      seen: true,
      flagged: false,
      recipient_to: recipients.join(', '),
      size: 1024 + (payload.body_text || '').length * 6,
      importance: 0,
      content_type: payload.format === 'html' ? 'text/html' : 'text/plain',
      category: '',
      labels: [],
      preview_snippet: previewSnippet(payload.body_text || payload.body_html || ''),
    },
    content: {
      id: uid,
      uid_validity: 1,
      subject: payload.subject || '(no subject)',
      from_name: store.account.display_name || '',
      from_address: payload.from || store.account.email_address,
      cc: (payload.cc || []).join(', '),
      bcc: (payload.bcc || []).join(', '),
      date,
      html_body: html,
      plain_body: payload.body_text || '',
      draft_send_options: payload.draft_send_options,
      attachments,
    },
  }
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

// Apply a queued offline action to the store. The real backend replays these
// against IMAP; here the local state simply is the truth.
function applyAction({ action_type: type, target_uid: uid, target_folder: folder, payload = {} }) {
  const mail = uid ? findMail(uid, folder) : null

  switch (type) {
    case 'mark_read':
      if (mail) mail.preview.seen = true
      break
    case 'mark_unread':
      if (mail) mail.preview.seen = false
      break
    case 'flag':
    case 'star':
      if (mail) mail.preview.flagged = true
      break
    case 'unflag':
    case 'unstar':
      if (mail) mail.preview.flagged = false
      break
    case 'delete':
      if (mail) {
        // Deleting from Trash is permanent; anything else lands in Trash.
        if (mail.mailbox === 'Trash') {
          store.mails = store.mails.filter((m) => m !== mail)
        } else {
          mail.mailbox = 'Trash'
        }
      }
      break
    case 'move':
      if (mail && payload.destination) mail.mailbox = payload.destination
      break
    case 'label':
    case 'label_add':
    case 'label_remove':
      if (mail && payload.label) {
        const label = String(payload.label)
        const has = mail.preview.labels.some((l) => l.toLowerCase() === label.toLowerCase())
        if (payload.remove || type === 'label_remove') {
          mail.preview.labels = mail.preview.labels.filter((l) => l.toLowerCase() !== label.toLowerCase())
        } else if (!has) {
          mail.preview.labels.push(label)
        }
      }
      break
    case 'send':
      if (Date.parse(payload.scheduled_send_at) > Date.now()) {
        store.scheduled.push({ id: newId(), scheduled_at: payload.scheduled_send_at, payload })
        break
      }
      store.mails.push(messageFromCompose(payload, 'Sent'))
      break
    case 'forward':
    case 'forward_many': {
      const targets = type === 'forward_many'
        ? (payload.targets || []).map((target) => findMail(target.uid, target.mailbox)) : [mail]
      for (const original of targets.filter(Boolean)) {
        const subject = payload.subject || `${payload.subject_prefix || 'Fwd:'} ${original.preview.subject}`
        store.mails.push(messageFromCompose({ ...payload, subject,
          body_text: [payload.body_text, original.content.plain_body].filter(Boolean).join('\n\n'),
          body_html: [payload.body_html, original.content.html_body].filter(Boolean).join('<hr>'),
        }, 'Sent'))
      }
      break
    }
    case 'save_draft': {
      // Re-saving a draft replaces the previous copy rather than piling up.
      if (uid) store.mails = store.mails.filter((m) => m.preview.id !== String(uid))
      const draft = messageFromCompose(payload, 'Drafts')
      store.mails.push(draft)
      return draft.preview.id
    }
    default:
      break
  }
  if (folder) store.lastSyncAt = new Date().toISOString()
  return null
}

// ── Calendar helpers ──

// Naive wall-clock millis, matching calendarApi.naiveMsLocal on the client and
// the Rust side's "parse ISO-local as if UTC" convention.
function naiveMs(isoLocal) {
  if (!isoLocal) return null
  const m = String(isoLocal).match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/)
  if (!m) return null
  const [, y, mo, d, h, mi] = m
  return Date.UTC(Number(y), Number(mo) - 1, Number(d), h ? Number(h) : 0, mi ? Number(mi) : 0)
}

const DAY_MS = 86_400_000

function calendarInstances(event, from, to) {
  const { id, card } = event
  const firstStart = naiveMs(card.start)
  if (firstStart === null) return []
  const duration = Math.max(naiveMs(card.end) - firstStart, card.allDay ? DAY_MS : 60_000)
  const { freq = 'none', interval = 1, byWeekday = [], count, until } = card.recurrence || {}
  const recurring = freq !== 'none'
  const first = new Date(firstStart)
  const results = []
  const step = Math.max(1, Number(interval) || 1)
  const calendar = store.calendars.find((item) => item.calendarId === card.calendarId)
  const untilMs = naiveMs(until)
  const format = (value) => new Date(value).toISOString().slice(0, card.allDay ? 10 : 16)
  let occurrences = 0

  for (let day = 0; day <= 36_600; day++) {
    const original = firstStart + day * DAY_MS
    if (original > to || (untilMs !== null && original >= untilMs + DAY_MS)) break
    const date = new Date(original)
    const months = (date.getUTCFullYear() - first.getUTCFullYear()) * 12 + date.getUTCMonth() - first.getUTCMonth()
    const matches = day === 0 || (freq === 'daily' && day % step === 0)
      || (freq === 'weekly' && Math.floor(day / 7) % step === 0
        && (byWeekday.length ? byWeekday.includes(date.getUTCDay()) : day % 7 === 0))
      || ((freq === 'monthly' || freq === 'yearly') && months % (freq === 'monthly' ? step : step * 12) === 0
        && date.getUTCDate() === first.getUTCDate())
    if (!matches) continue
    if (count > 0 && ++occurrences > count) break
    const change = event.occurrences?.[original]
    const startMs = change ? naiveMs(change.start) : original
    const endMs = change ? naiveMs(change.end) ?? startMs + duration : original + duration
    if (change !== null && startMs <= to && endMs >= from) {
      results.push({ id, calendarId: card.calendarId, calendarName: calendar?.name || '',
        calendarColor: calendar?.color || '#3b82f6', isRecurring: recurring, instanceKey: `${id}@${original}`,
        startMs, endMs, card: change || { ...card, start: format(startMs), end: format(endMs) } })
    }
    if (!recurring) break
  }
  return results
}

// ── Routing ──

const ROUTES = []
const route = (method, pattern, handler) => ROUTES.push({ method, pattern, handler })

const P = (template) =>
  new RegExp(`^${template.replace(/:[a-z_]+/gi, '([^/]+)')}$`)

// Auth / accounts
const demoAccounts = () => [store.account, ...(store.microsoftAccount ? [store.microsoftAccount] : [])]
const findDemoAccount = (id) => demoAccounts().find((account) => String(account.account_id) === String(id))

route('GET', P('/api/auth/accounts'), () => json({ accounts: demoAccounts() }))
route('POST', P('/api/auth/setup'), () => json({ status: 'success', account_id: store.accountId }))
route('POST', P('/api/auth/probe'), () => json({ status: 'success' }))
route('POST', P('/api/auth/mailboxes-preview'), () =>
  json({ mailboxes: store.mailboxes, folders: store.mailboxes, labels: [], roles: store.roles, noselect: [] }))
route('POST', P('/api/account/finalize'), () => json({ status: 'success', account_id: store.accountId }))

route('GET', P('/api/account/:id/settings'), (_m, [id]) => {
  const account = findDemoAccount(id)
  if (!account) return notFound('Account not found')
  return json({
    account_id: account.account_id,
    email_address: account.email_address,
    display_name: account.display_name,
    imap_server: account.imap_host,
    imap_port: account.imap_port,
    smtp_server: account.smtp_host,
    smtp_port: account.smtp_port,
    ssl_mode: account.ssl_mode,
    smtp_ssl_mode: account.smtp_ssl_mode,
    font: account.font,
    layout: account.layout,
    mailbox_order: account.mailbox_order,
    label_order: account.label_order,
    mailbox_count_display: account.mailbox_count_display,
    conversation_view: account.conversation_view,
    thread_order: account.thread_order,
  })
})

// Every account preference write just records the value and reports success.
const ACCOUNT_PREF_FIELDS = {
  font: 'font',
  theme: 'theme',
  layout: 'layout',
  'label-order': 'label_order',
  'mailbox-order': 'mailbox_order',
  'mailbox-count-display': 'mailbox_count_display',
  'conversation-view': 'conversation_view',
}
for (const [segment, field] of Object.entries(ACCOUNT_PREF_FIELDS)) {
  route('GET', P(`/api/account/:id/${segment}`), (_m, [id]) => {
    const account = findDemoAccount(id)
    return account ? json({ [field]: account[field] ?? null }) : notFound('Account not found')
  })
  const write = (_m, [id], body) => {
    const account = findDemoAccount(id)
    if (!account) return notFound('Account not found')
    if (body && typeof body === 'object') {
      const value = body[field] ?? body.value ?? Object.values(body)[0]
      account[field] = typeof value === 'string' || value === null ? value : JSON.stringify(value)
    }
    return ok()
  }
  route('PUT', P(`/api/account/:id/${segment}`), write)
  route('POST', P(`/api/account/:id/${segment}`), write)
}
route('PUT', P('/api/account/:id/settings'), (_m, _p, body) => {
  Object.assign(store.account, {
    display_name: body?.display_name ?? store.account.display_name,
    email_address: body?.email_address ?? store.account.email_address,
    imap_host: body?.imap_server ?? store.account.imap_host,
    smtp_host: body?.smtp_server ?? store.account.smtp_host,
  })
  return ok()
})
route('PATCH', P('/api/account/:id/settings'), (_m, [id], body) => {
  const account = findDemoAccount(id)
  if (!account) return notFound('Account not found')
  if (body?.imapServer != null) account.imap_host = body.imapServer
  if (body?.imapPort != null) account.imap_port = Number(body.imapPort)
  if (body?.sslMode != null) account.ssl_mode = body.sslMode
  if (body?.smtpServer != null) account.smtp_host = body.smtpServer
  if (body?.smtpPort != null) account.smtp_port = Number(body.smtpPort)
  if (body?.smtpSslMode != null) account.smtp_ssl_mode = body.smtpSslMode
  return ok()
})
route('DELETE', P('/api/account/:id'), () => ok())

// Security
route('GET', P('/api/security/settings'), () => json(store.securitySettings))
route('PUT', P('/api/security/settings'), (_m, _p, body) => {
  store.securitySettings = { ...store.securitySettings, ...(body || {}) }
  return json(store.securitySettings)
})
route('POST', P('/api/security/settings'), (_m, _p, body) => {
  store.securitySettings = { ...store.securitySettings, ...(body || {}) }
  return json(store.securitySettings)
})

// Avatar — the UI falls back to generated initials when this 404s.
route('GET', P('/api/avatar/:id'), () => notFound('No avatar'))

// Mail
const mailboxPayload = () => ({
  mailboxes: store.mailboxes,
  folders: store.mailboxes.filter((m) => !/^labels\//i.test(m)),
  labels: store.mailboxes.filter((m) => /^labels\//i.test(m)),
  roles: store.roles,
  noselect: [],
  unsubscribed: store.unsubscribedFolders,
})

route('GET', P('/api/mail/:id/mailboxes'), () => json(mailboxPayload()))
route('GET', P('/api/offline/:id/local-mailboxes'), () => json(mailboxPayload()))
route('POST', P('/api/mail/:id/mailboxes'), (_m, _p, body) => {
  const name = (body?.name || '').trim()
  if (name && !store.mailboxes.includes(name)) store.mailboxes.push(name)
  return ok()
})
route('POST', P('/api/mail/:id/connect-stored'), () => ok())
route('POST', P('/api/mail/:id/disconnect'), () => ok())
route('GET', P('/api/mail/:id/proxy-image'), () => notFound('Remote images are disabled in the demo'))
route('GET', P('/api/mail/:id/import-preview'), () => notFound('Nothing to import'))

const listHandler = (_m, params, _b, url) => {
  const mailbox = url.searchParams.get('mailbox') || 'INBOX'
  const page = Number(url.searchParams.get('page') || 1)
  const perPage = Number(url.searchParams.get('per_page') || 50)
  const rows = mailsIn(mailbox)
  const start = (page - 1) * perPage
  return json({
    total_count: rows.length,
    mails: rows.slice(start, start + perPage).map((m) => m.preview),
  })
}
route('GET', P('/api/offline/:id/local-list'), listHandler)
route('GET', P('/api/mail/:id/list'), listHandler)

route('GET', P('/api/v2/offline/:id/messages'), (_m, _p, _b, { searchParams: params }) => {
  const limit = Math.min(500, Math.max(1, Number(params.get('limit')) || 100))
  const search = (params.get('search') || '').trim().toLowerCase()
  const rows = mailsIn(params.get('mailbox') || 'INBOX')
    .filter(({ preview }) => (params.get('unread_only') !== 'true' || !preview.seen)
      && (params.get('starred_only') !== 'true' || preview.flagged)
      && [preview.subject, preview.name, preview.address].some((value) => value.toLowerCase().includes(search)))
    .map(({ mailbox, preview }) => ({ ...preview, mailbox, date_ms: Date.parse(preview.date) || 0 }))
    .sort((a, b) => b.date_ms - a.date_ms || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
  const cursorTs = Number(params.get('cursor_ts'))
  const cursorUid = params.get('cursor_uid')
  const remaining = cursorUid === null ? rows : rows.filter(({ date_ms, id }) =>
    date_ms < cursorTs || (date_ms === cursorTs && id < cursorUid))
  const page = remaining.slice(0, limit)
  const last = page.at(-1)
  const has_more = remaining.length > limit
  return json({ rows: page, limit, has_more, total_count: params.get('include_total') === 'false' ? null : rows.length,
    next_cursor: has_more ? { cursor_ts: last.date_ms, cursor_uid: last.id } : null })
})

const contentHandler = (_m, params) => {
  const mail = findMail(params[1])
  return mail ? json(mail.content) : notFound('Mail not found')
}
route('GET', P('/api/offline/:id/local-content/:uid'), contentHandler)
route('GET', P('/api/mail/:id/content/:uid'), contentHandler)

route('POST', P('/api/offline/:id/local-content/:uid/prefetch-inline'), () => json({ html: null }))
const demoAttachmentUrls = {
  'application/pdf': new URL('./files/sample-document.pdf', import.meta.url).href,
  'application/zip': new URL('./files/sample-icons.zip', import.meta.url).href,
  'text/csv': new URL('./files/headcount-plan.csv', import.meta.url).href,
  'ferry-morning.jpg': new URL('./files/ferry-morning.jpg', import.meta.url).href,
  'harbour.jpg': new URL('./files/harbour.jpg', import.meta.url).href,
}
const attachmentHandler = async (_m, [, uid, index], _b, url) => {
  const files = findMail(uid, url.searchParams.get('mailbox'))?.content.attachments || []
  const file = files.find(({ id }) => id === decodeURIComponent(index)) || files[Number(index)]
  if (!file) return notFound('Attachment not cached in this demo')
  const data = store.attachmentData.get(file.id)
  const fixture = demoAttachmentUrls[file.filename] || demoAttachmentUrls[file.content_type]
  if (data === undefined && !fixture) return notFound('Attachment not cached in this demo')
  const bytes = data === undefined ? await (await fetch(fixture)).arrayBuffer()
    : Uint8Array.from(atob(data), (character) => character.charCodeAt(0))
  return new Response(bytes, { headers: {
    'Content-Type': file.content_type,
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
  } })
}
route('GET', P('/api/offline/:id/local-content/:uid/attachments/:index'), attachmentHandler)
route('GET', P('/api/mail/:id/content/:uid/attachments/:index'), attachmentHandler)
route('GET', P('/api/offline/:id/local-raw/:uid'), () => notFound('Raw message not cached'))
route('GET', P('/api/mail/:id/raw/:uid'), () => notFound('Raw message not available'))
route('GET', P('/api/offline/:id/inline-assets/:assetId'), () => notFound('Inline asset not cached'))

const replySeed = (_m, params) => {
  const mail = findMail(params[1])
  return json({
    message_id: mail?.preview.message_id || '',
    references: mail?.preview.references || '',
    in_reply_to: mail?.preview.message_id || '',
    reply_to: mail?.preview.address || '',
  })
}
route('GET', P('/api/offline/:id/reply-seed/:uid'), replySeed)
route('GET', P('/api/mail/:id/reply-seed/:uid'), replySeed)

// Advanced search runs over the whole store the same way the backend does.
const searchHandler = (_m, _p, body) => {
  const q = body || {}
  const needle = (value) => (value || '').toString().trim().toLowerCase()
  const scopeBoxes = q.scope === 'mailboxes' && Array.isArray(q.mailboxes) && q.mailboxes.length
    ? new Set(q.mailboxes.map((m) => m.toLowerCase()))
    : null

  const matches = store.mails.filter(({ mailbox, preview, content }) => {
    if (scopeBoxes && !scopeBoxes.has(mailbox.toLowerCase())) return false
    if (q.from && !needle(preview.address).includes(needle(q.from)) && !needle(preview.name).includes(needle(q.from))) return false
    if (q.to && !needle(preview.recipient_to).includes(needle(q.to))) return false
    if (q.cc && !needle(content.cc).includes(needle(q.cc))) return false
    if (q.subject && !needle(preview.subject).includes(needle(q.subject))) return false
    if (q.keywords) {
      const hay = `${preview.subject} ${preview.name} ${preview.address} ${content.plain_body}`.toLowerCase()
      if (!hay.includes(needle(q.keywords))) return false
    }
    if (q.readStatus === 'read' && !preview.seen) return false
    if (q.readStatus === 'unread' && preview.seen) return false
    if (q.hasAttachments && content.attachments.length === 0) return false
    if (q.dateStart && new Date(preview.date) < new Date(q.dateStart)) return false
    if (q.dateEnd && new Date(preview.date) > new Date(`${q.dateEnd}T23:59:59`)) return false
    return true
  })

  const sorted = matches.sort((a, b) => new Date(b.preview.date) - new Date(a.preview.date))
  return json({
    total_count: sorted.length,
    mails: sorted.map(({ mailbox, preview }) => ({ mailbox, ...preview })),
  })
}
route('POST', P('/api/offline/:id/search-advanced'), searchHandler)
route('POST', P('/api/mail/:id/search-advanced'), searchHandler)

// Offline sync
route('PUT', P('/api/mail-sync/settings'), () => new Response(null, { status: 204 }))
route('GET', P('/api/offline/:id/status'), () =>
  json({
    network_online: navigator.onLine,
    backend_reachable: true,
    imap_reachable: true,
    smtp_reachable: true,
    queue_depth: store.queueDepth + store.scheduled.length,
    sync_state: 'idle',
    last_sync_at: store.lastSyncAt,
    last_error: null,
    transfer: null,
  }))

route('POST', P('/api/offline/:id/sync-now'), () => {
  store.queueDepth = 0
  store.lastSyncAt = new Date().toISOString()
  return json({ status: 'ok', processed: 0 })
})
route('POST', P('/api/offline/:id/sync-mailbox'), () => json({ status: 'ok', processed: 0 }))
route('GET', P('/api/offline/:id/mailbox-counts'), () => json({ counts: mailboxCounts() }))
route('GET', P('/api/offline/:id/outbox'), () => json(store.scheduled.map(({ id, scheduled_at, payload }) => ({
  id, scheduled_at, subject: payload.subject, recipients: (payload.to || []).join(', '),
  status: 'pending', attempt_count: 0, can_cancel: true, retryable: false,
}))))
const removeOutboxEntry = (_m, [, id]) => {
  const index = store.scheduled.findIndex((entry) => String(entry.id) === id)
  if (index === -1) return notFound('Outbox item not found')
  store.scheduled.splice(index, 1)
  return ok()
}
route('POST', P('/api/offline/:id/outbox/:entryId/cancel'), removeOutboxEntry)
route('DELETE', P('/api/offline/:id/outbox/:entryId'), removeOutboxEntry)
// The demo outbox only holds scheduled sends, so nothing is ever retried.
route('POST', P('/api/offline/:id/retry-actions'), () => json({ retried: 0 }))
route('POST', P('/api/offline/:id/spam-feedback'), () => ok())

route('POST', P('/api/offline/:id/actions'), (_m, _p, body) => {
  const draftId = applyAction(body || {})
  return json({ status: 'ok', queued_id: newId(), draft_id: draftId,
    draft_mailbox: draftId ? 'Drafts' : null, draft_uid_validity: draftId ? 1 : null })
})

route('GET', P('/api/offline/:id/config'), () => json(store.offlineConfig))
route('PUT', P('/api/offline/:id/config'), (_m, _p, body) => {
  store.offlineConfig = { ...store.offlineConfig, ...(body || {}) }
  return json(store.offlineConfig)
})
route('POST', P('/api/offline/:id/config'), (_m, _p, body) => {
  store.offlineConfig = { ...store.offlineConfig, ...(body || {}) }
  return json(store.offlineConfig)
})

route('GET', P('/api/offline/:id/blocked-senders'), () => json(store.blockedSenders))
route('POST', P('/api/offline/:id/blocked-senders'), (_m, _p, body) => {
  const record = {
    id: newId(),
    sender: body?.sender || '',
    action_type: body?.action_type || 'delete',
    target_folder: body?.target_folder || null,
    created_at: new Date().toISOString(),
  }
  store.blockedSenders.push(record)
  return json(record)
})
route('DELETE', P('/api/offline/:id/blocked-senders/:ruleId'), (_m, params) => {
  store.blockedSenders = store.blockedSenders.filter((r) => String(r.id) !== String(params[1]))
  return ok()
})

// Google / CalDAV / CardDAV — nothing to connect to, so everything reports unavailable.
route('GET', P('/api/google/:id/status'), () => json({ available: false, gmail: false, configured: false }))
route('GET', P('/api/google/:id/calendar-access'), () => json({ gmail: false, configured: false, granted: false }))
route('GET', P('/api/google/:id/contacts-access'), () => json({ gmail: false, configured: false, granted: false }))
route('GET', P('/api/google/:id/tasks-access'), () => json({ gmail: false, configured: false, granted: false }))
route('GET', P('/api/oauth/google/config'), () => json({ configured: false }))
route('POST', P('/api/oauth/google/begin'), () =>
  json({ status: 'error', message: 'Google sign-in is not available in the demo.' }, 400))
route('GET', P('/api/oauth/google/status/:flowId'), () =>
  json({ status: 'error', message: 'Google sign-in is not available in the demo.' }))
route('POST', P('/api/oauth/google/finalize'), () =>
  json({ status: 'error', message: 'Google sign-in is not available in the demo.' }, 400))
route('POST', P('/api/oauth/google/reconnect'), () =>
  json({ status: 'error', message: 'Google sign-in is not available in the demo.' }, 400))
route('POST', P('/api/oauth/google/mailboxes-preview'), () => json(mailboxPayload()))

const microsoftIdentity = { email: 'outlook@example.com', display_name: 'Outlook Demo' }
const microsoftFlows = new Map()

route('GET', P('/api/oauth/microsoft/status'), () => json({ configured: true, provider: 'microsoft' }))
route('POST', P('/api/oauth/microsoft/start'), () => {
  const now = Date.now()
  for (const [id, flow] of microsoftFlows) {
    if (flow.expiresAt <= now) microsoftFlows.delete(id)
  }
  const id = `demo-microsoft-${newId()}`
  microsoftFlows.set(id, { polled: false, ready: false, expiresAt: now + 5 * 60 * 1000 })
  const consentPage = new URL('./microsoft-consent.html?no-inline', import.meta.url)
  return json({ flow_id: id, auth_url: consentPage.href })
})
route('GET', P('/api/oauth/microsoft/poll/:flowId'), (_m, [flowId]) => {
  const flow = microsoftFlows.get(flowId)
  if (!flow || flow.expiresAt <= Date.now()) return json({ status: 'error', error: 'Microsoft sign-in session expired.' }, 404)
  if (!flow.polled) {
    flow.polled = true
    return json({ status: 'pending' })
  }
  flow.ready = true
  return json({ status: 'ready', ...microsoftIdentity })
})
route('POST', P('/api/oauth/microsoft/complete'), (_m, _p, body) => {
  const flow = microsoftFlows.get(body?.flow_id)
  if (!flow?.ready || flow.expiresAt <= Date.now()) {
    return json({ status: 'error', error: 'Microsoft sign-in is not ready.' }, 400)
  }
  if (body.account_id != null && String(body.account_id) !== String(store.microsoftAccount?.account_id)) {
    return json({ status: 'error', error: 'Microsoft account not found.' }, 404)
  }
  store.microsoftAccount ??= {
    ...store.account,
    account_id: newId(),
    provider_type: 'microsoft',
    oauth_provider: 'microsoft',
    email_address: microsoftIdentity.email,
    display_name: microsoftIdentity.display_name,
    language: body.language ?? store.account.language,
    imap_host: 'outlook.office365.com',
    imap_port: 993,
    ssl_mode: 'SSL',
    smtp_host: 'smtp.office365.com',
    smtp_port: 587,
    smtp_ssl_mode: 'STARTTLS',
  }
  microsoftFlows.delete(body.flow_id)
  return json({ status: 'success', ...store.microsoftAccount })
})

route('GET', P('/api/caldav/:id/status'), () => json({ available: false, configured: false }))
route('GET', P('/api/caldav/:id/config'), () => json({ url: '', username: '', hasPassword: false }))
route('PUT', P('/api/caldav/:id/config'), () =>
  json({ status: 'error', message: 'CalDAV is not available in the demo.' }, 400))
route('GET', P('/api/carddav/:id/status'), () => json({ available: false, configured: false }))
route('GET', P('/api/carddav/:id/config'), () => json({ url: '', username: '', hasPassword: false }))
route('PUT', P('/api/carddav/:id/config'), () =>
  json({ status: 'error', message: 'CardDAV is not available in the demo.' }, 400))

// Contacts
route('GET', P('/api/contacts/:id'), (_m, _p, _b, url) => {
  const search = (url.searchParams.get('search') || '').toLowerCase()
  const favorites = url.searchParams.get('favorites') === 'true'
  const list = url.searchParams.get('list')
  const listName = list ? store.contactLists.find((l) => String(l.list_id) === String(list))?.name : null

  let rows = store.contacts
  if (favorites) rows = rows.filter((r) => r.card.isFavorite)
  if (listName) rows = rows.filter((r) => (r.card.categories || []).some((c) => c.toLowerCase() === listName.toLowerCase()))
  if (search) {
    rows = rows.filter((r) => {
      const hay = [
        r.card.displayName,
        r.card.name?.first,
        r.card.name?.last,
        r.card.organization?.company,
        ...(r.card.emails || []).map((e) => e.value),
        ...(r.card.phones || []).map((p) => p.value),
      ].join(' ').toLowerCase()
      return hay.includes(search)
    })
  }
  return json(rows)
})

route('GET', P('/api/contacts/:id/lists'), () =>
  json({
    lists: store.contactLists.map((l) => ({
      ...l,
      count: store.contacts.filter((c) => (c.card.categories || []).some((x) => x.toLowerCase() === l.name.toLowerCase())).length,
    })),
    total: store.contacts.length,
    favorites: store.contacts.filter((c) => c.card.isFavorite).length,
  }))
route('POST', P('/api/contacts/:id/lists'), (_m, _p, body) => {
  const record = { list_id: newId(), name: body?.name || 'New list' }
  store.contactLists.push(record)
  return json(record)
})
route('PUT', P('/api/contacts/:id/lists/:listId'), (_m, params, body) => {
  const list = store.contactLists.find((l) => String(l.list_id) === String(params[1]))
  if (list && body?.name) {
    const oldName = list.name
    list.name = body.name
    for (const c of store.contacts) {
      if (Array.isArray(c.card.categories)) {
        c.card.categories = c.card.categories.map((cat) => (cat.toLowerCase() === oldName.toLowerCase() ? body.name : cat))
      }
    }
  }
  return ok()
})
route('DELETE', P('/api/contacts/:id/lists/:listId'), (_m, params) => {
  store.contactLists = store.contactLists.filter((l) => String(l.list_id) !== String(params[1]))
  return ok()
})

// People who have written recently but are not in the address book yet.
route('GET', P('/api/contacts/:id/suggestions'), () => {
  const known = new Set(
    store.contacts.flatMap((c) => (c.card.emails || []).map((e) => (e.value || '').toLowerCase())),
  )
  const byEmail = new Map()
  for (const { mailbox, preview } of store.mails) {
    if (mailbox !== 'INBOX') continue
    const email = (preview.address || '').toLowerCase()
    if (!email || known.has(email)) continue
    const existing = byEmail.get(email)
    if (existing) {
      existing.count += 1
      if (!existing.name && preview.name) existing.name = preview.name
    } else {
      byEmail.set(email, { name: preview.name || '', email: preview.address, count: 1 })
    }
  }
  return json([...byEmail.values()].sort((a, b) => b.count - a.count).slice(0, 6))
})
route('GET', P('/api/contacts/:id/export'), (_m, _p, _b, url) => {
  const idsParam = url.searchParams.get('ids')
  const ids = idsParam ? new Set(idsParam.split(',')) : null
  const rows = ids ? store.contacts.filter((c) => ids.has(String(c.id))) : store.contacts
  return text(rows.map((c) => `BEGIN:VCARD\nVERSION:3.0\nFN:${c.card.displayName}\nEND:VCARD`).join('\n'))
})
route('POST', P('/api/contacts/:id/import'), () => json({ status: 'ok', imported: 0 }))
route('POST', P('/api/contacts/:id/google-sync'), () =>
  json({ status: 'error', message: 'Google sync is not available in the demo.' }, 400))
route('POST', P('/api/contacts/:id/carddav-sync'), () =>
  json({ status: 'error', message: 'CardDAV sync is not available in the demo.' }, 400))

route('POST', P('/api/contacts/:id'), (_m, _p, body) => {
  const record = { id: newId(), card: body || {}, createdAt: new Date().toISOString(), updatedAt: null }
  store.contacts.push(record)
  return json(record)
})
route('PUT', P('/api/contacts/:id/:contactId'), (_m, params, body) => {
  const record = store.contacts.find((c) => String(c.id) === String(params[1]))
  if (!record) return notFound('Contact not found')
  record.card = body || record.card
  record.updatedAt = new Date().toISOString()
  return json(record)
})
route('DELETE', P('/api/contacts/:id/:contactId'), (_m, params) => {
  store.contacts = store.contacts.filter((c) => String(c.id) !== String(params[1]))
  return ok()
})

// Tasks
for (const [section, key] of [['tasks', 'tasksBackend'], ['contacts', 'contactsBackend']]) {
  route('GET', P(`/api/${section}/:id/backend`), () => json({ backend: store[key] }))
  route('PUT', P(`/api/${section}/:id/backend`), (_m, _p, body) => {
    store[key] = body?.backend === 'local' ? 'local' : ''
    return json({ backend: store[key] })
  })
}
route('GET', P('/api/carddav/:id/address-books'), () => json([]))
route('GET', P('/api/tasks/:id'), (_m, _p, _b, url) => {
  const list = url.searchParams.get('list')
  const search = (url.searchParams.get('search') || '').toLowerCase()
  const completed = url.searchParams.get('completed')
  const starred = url.searchParams.get('starred') === 'true'

  let rows = store.tasks
  if (list != null) rows = rows.filter((r) => String(r.card.listId) === String(list))
  if (completed != null) rows = rows.filter((r) => !!r.card.completed === (completed === 'true'))
  if (starred) rows = rows.filter((r) => r.card.starred)
  if (search) rows = rows.filter((r) => `${r.card.title} ${r.card.notes}`.toLowerCase().includes(search))
  return json(rows)
})

route('GET', P('/api/tasks/:id/lists'), () => {
  const open = store.tasks.filter((t) => !t.card.completed)
  const now = new Date()
  const todayLocal = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  const todayCutoff = naiveMs(`${todayLocal}T23:59`)
  return json({
    lists: store.taskLists.map((l) => ({
      ...l,
      count: open.filter((t) => String(t.card.listId) === String(l.listId)).length,
    })),
    total: open.length,
    today: open.filter((t) => t.card.due && naiveMs(t.card.due) <= todayCutoff).length,
    starred: open.filter((t) => t.card.starred).length,
  })
})
route('POST', P('/api/tasks/:id/lists'), (_m, _p, body) => {
  const record = { listId: newId(), name: body?.name || 'New list', color: body?.color || '#3b82f6', isDefault: false, count: 0 }
  store.taskLists.push(record)
  return json(record)
})
route('POST', P('/api/tasks/:id/lists/:listId/reorder'), (_m, params, body) => {
  const rows = store.tasks.filter((task) => String(task.card.listId) === params[1] && !task.card.completed)
    .sort((a, b) => (a.position ?? a.id) - (b.position ?? b.id))
  const source = rows.find((task) => task.id === Number(body?.source))
  const ordered = rows.filter((task) => task !== source)
  const target = ordered.findIndex((task) => task.id === Number(body?.before))
  if (!source || target < 0) return json({ message: 'Select two open tasks in the same list.' }, 400)
  ordered.splice(target + Number(body.after === true), 0, source)
  ordered.forEach((task, position) => { task.position = position })
  return ok()
})
route('PUT', P('/api/tasks/:id/lists/:listId'), (_m, params, body) => {
  const list = store.taskLists.find((l) => String(l.listId) === String(params[1]))
  if (list) Object.assign(list, body || {})
  return ok()
})
route('DELETE', P('/api/tasks/:id/lists/:listId'), (_m, params) => {
  store.taskLists = store.taskLists.filter((l) => String(l.listId) !== String(params[1]))
  store.tasks = store.tasks.filter((t) => String(t.card.listId) !== String(params[1]))
  return ok()
})

route('POST', P('/api/tasks/:id/clear-completed'), (_m, _p, body) => {
  const taskIds = Array.isArray(body?.task_ids) ? new Set(body.task_ids.map(String)) : null
  const list = body?.list
  const before = store.tasks.length
  store.tasks = store.tasks.filter((t) => {
    if (!t.card.completed) return true
    if (taskIds) return !taskIds.has(String(t.id))
    return list != null && String(t.card.listId) !== String(list)
  })
  return json({ status: 'success', removed: before - store.tasks.length })
})
route('POST', P('/api/tasks/:id/google-sync'), () =>
  json({ status: 'error', message: 'Google sync is not available in the demo.' }, 400))
route('POST', P('/api/tasks/:id/caldav-sync'), () =>
  json({ status: 'error', message: 'CalDAV sync is not available in the demo.' }, 400))

route('POST', P('/api/tasks/:id'), (_m, _p, body) => {
  const id = newId()
  const record = { id, card: { ...(body || {}), uid: `task-${id}` }, createdAt: new Date().toISOString(), updatedAt: null }
  store.tasks.push(record)
  return json(record)
})
route('PUT', P('/api/tasks/:id/:taskId'), (_m, params, body) => {
  const record = store.tasks.find((t) => String(t.id) === String(params[1]))
  if (!record) return notFound('Task not found')
  record.card = { ...record.card, ...(body || {}) }
  record.updatedAt = new Date().toISOString()
  return json(record)
})
route('DELETE', P('/api/tasks/:id/:taskId'), (_m, params) => {
  store.tasks = store.tasks.filter((t) => String(t.id) !== String(params[1]))
  return ok()
})

// Calendar
route('GET', P('/api/calendar/:id/events'), (_m, _p, _b, url) => {
  const from = url.searchParams.get('from')
  const to = url.searchParams.get('to')
  const search = (url.searchParams.get('search') || '').toLowerCase()
  const calendars = url.searchParams.get('calendars')
  const visible = calendars ? new Set(calendars.split(',')) : null

  let rows = store.events
  if (visible) rows = rows.filter((e) => visible.has(String(e.card.calendarId)))
  if (search) rows = rows.filter((e) => `${e.card.title} ${e.card.location} ${e.card.description}`.toLowerCase().includes(search))
  const now = Date.now()
  const lo = from === null ? now - 31 * DAY_MS : Number(from)
  const hi = to === null ? now + 31 * DAY_MS : Number(to)
  return json(rows.flatMap((event) => calendarInstances(event, lo, hi)))
})

route('GET', P('/api/calendar/:id/free-slots'), (_m, [id], _body, { searchParams }) => {
  if (id !== String(store.accountId)) return notFound('Account not found')
  const days = Number(searchParams.get('days') ?? 3)
  const duration = Number(searchParams.get('duration_mins') ?? 30)
  const startHour = Number(searchParams.get('start_hour') ?? 9)
  const endHour = Number(searchParams.get('end_hour') ?? 17)
  if (![days, duration, startHour, endHour].every(Number.isInteger)
    || days < 1 || days > 31 || duration < 1 || duration > 1440 || startHour < 0 || endHour > 24 || endHour <= startHour) {
    return json({ message: 'Invalid free-slot search parameters.' }, 400)
  }

  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const dayCount = Math.min(days, 3)
  const weekdays = []
  for (const day = new Date(today); weekdays.length < dayCount;) {
    day.setDate(day.getDate() + 1)
    if (day.getDay() !== 0 && day.getDay() !== 6) weekdays.push(naiveMsLocal(day))
  }

  const selected = new Set((searchParams.get('calendars') || '').split(',').map(Number).filter(Boolean))
  const visible = new Set(store.calendars
    .filter(({ calendarId, isVisible }) => isVisible !== false && (!selected.size || selected.has(calendarId)))
    .map(({ calendarId }) => calendarId))
  const busy = store.events.filter(({ card }) => visible.has(card.calendarId))
    .flatMap((event) => calendarInstances(event, weekdays[0], weekdays.at(-1) + DAY_MS))
    .filter(({ card }) => card.busy !== false && card.status !== 'cancelled')
  const minute = 60_000
  const step = 15 * minute
  const slotLength = duration * minute
  const startOffset = startHour * 60 * minute
  const endOffset = endHour * 60 * minute
  const midpoint = startOffset + (endOffset - startOffset) / 2
  const format = (ms) => {
    const wall = new Date(ms)
    return new Date(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate(),
      wall.getUTCHours(), wall.getUTCMinutes()).toISOString()
  }
  const slots = []
  for (const day of weekdays) {
    let nextStart = day + startOffset
    for (const preferredStart of [day + startOffset, day + midpoint]) {
      for (let start = Math.max(nextStart, preferredStart); start + slotLength <= day + endOffset; start += step) {
        const end = start + slotLength
        if (busy.some((event) => event.startMs < end && event.endMs > start)) continue
        slots.push({ start: format(start), end: format(end) })
        nextStart = day + Math.ceil((end - day) / step) * step
        break
      }
    }
  }
  return json(slots)
})

route('GET', P('/api/calendar/:id/events/:eventId'), (_m, params) => {
  const record = store.events.find((e) => String(e.id) === String(params[1]))
  return record ? json(record) : notFound('Event not found')
})
route('POST', P('/api/calendar/:id/events'), (_m, _p, body) => {
  const id = newId()
  const record = { id, card: { ...(body || {}), uid: `event-${id}` }, createdAt: new Date().toISOString(), updatedAt: null }
  store.events.push(record)
  return json(record)
})
route('PUT', P('/api/calendar/:id/events/:eventId'), (_m, params, body) => {
  const record = store.events.find((e) => String(e.id) === String(params[1]))
  if (!record) return notFound('Event not found')
  record.card = { ...record.card, ...(body || {}) }
  record.updatedAt = new Date().toISOString()
  return json(record)
})
route('POST', P('/api/calendar/:id/events/:eventId/occurrence'), (_m, params, body) => {
  const event = store.events.find((item) => String(item.id) === params[1])
  if (!event) return notFound('Event not found')
  if (!Number.isFinite(body?.original)) return json({ message: 'Invalid occurrence.' }, 400)
  event.occurrences ??= {}
  event.occurrences[body.original] = body.card ? { ...event.card, ...body.card } : null
  return ok()
})
route('DELETE', P('/api/calendar/:id/events/:eventId'), (_m, params) => {
  store.events = store.events.filter((e) => String(e.id) !== String(params[1]))
  return ok()
})

route('GET', P('/api/calendar/:id/calendars'), () =>
  json({
    calendars: store.calendars.map((c) => ({
      ...c,
      count: store.events.filter((e) => String(e.card.calendarId) === String(c.calendarId)).length,
    })),
    total: store.events.length,
  }))
route('POST', P('/api/calendar/:id/calendars'), (_m, _p, body) => {
  const record = {
    calendarId: newId(),
    name: body?.name || 'New calendar',
    color: body?.color || '#3b82f6',
    isDefault: false,
    isVisible: true,
  }
  store.calendars.push(record)
  return json(record)
})
route('PUT', P('/api/calendar/:id/calendars/:calendarId'), (_m, params, body) => {
  const cal = store.calendars.find((c) => String(c.calendarId) === String(params[1]))
  if (cal) Object.assign(cal, body || {})
  return ok()
})
route('DELETE', P('/api/calendar/:id/calendars/:calendarId'), (_m, params) => {
  store.calendars = store.calendars.filter((c) => String(c.calendarId) !== String(params[1]))
  store.events = store.events.filter((e) => String(e.card.calendarId) !== String(params[1]))
  return ok()
})

route('GET', P('/api/calendar/:id/backend'), () => json({ backend: store.calendarBackend }))
route('PUT', P('/api/calendar/:id/backend'), (_m, _p, body) => {
  store.calendarBackend = body?.backend || 'local'
  return ok()
})
route('GET', P('/api/calendar/:id/export'), (_m, _p, _b, url) => {
  const idsParam = url.searchParams.get('ids')
  const calsParam = url.searchParams.get('calendars')
  const ids = idsParam ? new Set(idsParam.split(',')) : null
  const cals = calsParam ? new Set(calsParam.split(',')) : null
  let rows = store.events
  if (ids) rows = rows.filter((e) => ids.has(String(e.id)))
  if (cals) rows = rows.filter((e) => cals.has(String(e.card.calendarId)))
  return text(`BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:-//guvercin//demo//EN\n${rows
    .map((e) => `BEGIN:VEVENT\nUID:${e.card.uid}\nSUMMARY:${e.card.title}\nEND:VEVENT`)
    .join('\n')}\nEND:VCALENDAR`)
})
route('POST', P('/api/calendar/:id/import'), () => json({ status: 'ok', imported: 0 }))
route('POST', P('/api/calendar/:id/google-sync'), () =>
  json({ status: 'error', message: 'Google sync is not available in the demo.' }, 400))
route('POST', P('/api/calendar/:id/caldav-sync'), () =>
  json({ status: 'error', message: 'CalDAV sync is not available in the demo.' }, 400))

// Per-account records behind the newer side panels. Kept in memory only.
const collections = { identities: [], snippets: [], 'saved-searches': [], 'follow-ups': [], 'muted-threads': [] }
const createRecord = (name, body) => {
  const record = { ...body, id: newId(), created_at: new Date().toISOString() }
  collections[name].push(record)
  return record
}
const removeRecord = (name, matches) => {
  collections[name] = collections[name].filter((record) => !matches(record))
  return ok()
}
for (const name of ['identities', 'snippets', 'saved-searches']) {
  route('GET', P(`/api/${name}/:id`), () => json(collections[name]))
  route('POST', P(`/api/${name}/:id`), (_m, _p, body) => json(createRecord(name, body)))
  route('PUT', P(`/api/${name}/:id/:recordId`), (_m, params, body) => {
    const record = collections[name].find((entry) => String(entry.id) === params[1])
    return record ? json(Object.assign(record, body)) : notFound()
  })
  route('DELETE', P(`/api/${name}/:id/:recordId`), (_m, params) =>
    removeRecord(name, (entry) => String(entry.id) === params[1]))
}
route('GET', P('/api/follow-ups/:id'), () => json({ follow_ups: collections['follow-ups'] }))
route('POST', P('/api/follow-ups/:id'), (_m, _p, body) => {
  const record = collections['follow-ups'].find((entry) =>
    (body?.id ? entry.id === body.id : entry.message_id === body?.message_id))
  if (record) return json(Object.assign(record, body))
  return body?.id ? notFound() : json(createRecord('follow-ups', { ...body, status: 'pending' }))
})
route('DELETE', P('/api/follow-ups/:id'), (_m, _p, _b, url) =>
  removeRecord('follow-ups', (entry) => String(entry.id) === url.searchParams.get('id')))
route('GET', P('/api/muted-threads/:id'), () => json({ muted_threads: collections['muted-threads'] }))
route('POST', P('/api/muted-threads/:id'), (_m, _p, body) => json(createRecord('muted-threads', body)))
route('DELETE', P('/api/muted-threads/:id'), (_m, _p, _b, url) =>
  removeRecord('muted-threads', (entry) => entry.thread_key === url.searchParams.get('thread_key')))
route('POST', P('/api/mail/list-unsubscribe'), () => ok())
route('POST', P('/api/mail/:id/unsubscribe'), () => ok())

registerWorkflowRoutes((method, template, handler) => {
  if (method === 'GET' && template === '/api/security/diagnostics') {
    route(method, P(template), async (...args) => {
      const bundle = await handler(...args).json()
      // Synthetic results for the demo's in-memory profile.
      const response = json({
        ...bundle,
        schema_version: 2,
        sync_doctor: {
          sqlite_integrity: { passed: 2, failed: 0, blocked: 0, skipped: 0 },
          fts5_consistency: { passed: 1, failed: 0, blocked: 0, skipped: 0 },
          stranded_missing_bodies: { count: 1, checked_accounts: 1, blocked_accounts: 0, skipped_accounts: 0 },
          stuck_outbox: { count: 0, checked_accounts: 1, blocked_accounts: 0, skipped_accounts: 0 },
        },
      })
      response.headers.set('Cache-Control', 'no-store')
      return response
    })
    return
  }
  route(method, P(template), handler)
}, {
  json, notFound, findMail, mailsIn, applyAction, naiveMs, calendarInstances, collections,
})

registerSubscriptionRoutes((method, template, handler) => route(method, P(template), handler), { json })

registerSecurityRoutes((method, template, handler) => route(method, P(template), handler), {
  accountId: store.account.account_id, json, notFound,
})

// ── Mail storage + local archive import ──

const KIB = 1024
const MIB = 1024 * KIB
const storageState = { purgedBodies: false, avatarCacheBytes: Math.round(3.4 * MIB), vacuumed: false }

// A rough on-disk size per message: headers + cached body + attachments.
function demoMessageBytes(mail) {
  const attachments = (mail.content?.attachments || []).reduce((sum, file) => sum + (file.size || 0), 0)
  const body = storageState.purgedBodies ? 0 : (mail.content?.html_body || '').length + (mail.content?.plain_body || '').length
  return Math.max(mail.preview.size || 0, 6 * KIB + body * 2 + attachments)
}

function storageSummary() {
  const mails = store.mails
  const folders = store.mailboxes
    .map((mailbox) => {
      const rows = mails.filter((mail) => mail.mailbox.toLowerCase() === mailbox.toLowerCase())
      return {
        mailbox,
        message_count: rows.length,
        estimated_bytes: rows.reduce((sum, mail) => sum + demoMessageBytes(mail), 0),
      }
    })
    .filter((folder) => folder.message_count > 0)
    .sort((a, b) => b.estimated_bytes - a.estimated_bytes)
  const largest = [...mails]
    .sort((a, b) => demoMessageBytes(b) - demoMessageBytes(a))
    .slice(0, 5)
    .map((mail) => ({
      uid: mail.preview.id,
      mailbox: mail.mailbox,
      subject: mail.preview.subject,
      sender: mail.preview.name ? `${mail.preview.name} <${mail.preview.address}>` : mail.preview.address,
      date: mail.preview.date,
      estimated_bytes: demoMessageBytes(mail),
      has_attachments: (mail.content?.attachments || []).length > 0,
    }))
  const attachments = mails.flatMap((mail) => mail.content?.attachments || [])
  const cachedBodyBytes = storageState.purgedBodies ? 0 : mails.reduce((sum, mail) =>
    sum + (mail.content?.html_body || '').length + (mail.content?.plain_body || '').length, 0)
  return {
    db_bytes: (storageState.vacuumed ? 18.2 : 24.6) * MIB + cachedBodyBytes,
    avatar_cache_bytes: storageState.avatarCacheBytes,
    total_messages: mails.length,
    total_attachments: attachments.length,
    cached_body_bytes: cachedBodyBytes,
    attachment_bytes: attachments.reduce((sum, file) => sum + (file.size || 0), 0),
    folders,
    largest_messages: largest,
  }
}

route('GET', P('/api/storage/:id/summary'), () => json(storageSummary()))
route('POST', P('/api/storage/:id/purge-cache'), (_m, _p, body) => {
  const before = storageSummary()
  let clearedBodies = 0
  let clearedAvatarFiles = 0
  if (Number.isInteger(body?.clear_bodies_older_than_days) && !storageState.purgedBodies) {
    const cutoff = Date.now() - body.clear_bodies_older_than_days * 86_400_000
    clearedBodies = store.mails.filter((mail) => Date.parse(mail.preview.date) < cutoff).length
    if (clearedBodies > 0) storageState.purgedBodies = true
  }
  if (body?.clear_avatars && storageState.avatarCacheBytes > 0) {
    clearedAvatarFiles = 42
    storageState.avatarCacheBytes = 0
  }
  if (body?.vacuum) storageState.vacuumed = true
  const after = storageSummary()
  return json({
    cleared_bodies: clearedBodies,
    cleared_avatar_files: clearedAvatarFiles,
    reclaimed_bytes: Math.max(0, Math.round(before.db_bytes + before.avatar_cache_bytes - after.db_bytes - after.avatar_cache_bytes)),
  })
})

const DEMO_ARCHIVES = [
  {
    client: 'thunderbird',
    label: 'Thunderbird — default-release / Inbox',
    path: '/Users/demo/Library/Thunderbird/Profiles/k3x9q2ab.default-release/ImapMail/imap.guvercin.email/INBOX',
    size_bytes: Math.round(12.8 * MIB),
    format: 'mbox',
  },
  {
    client: 'apple_mail',
    label: 'Apple Mail — Archive',
    path: '/Users/demo/Library/Mail/V10/3F2A9C1E-7B4D-4E8A-9C61-0D5B2E7A1F44/Archive.mbox',
    size_bytes: Math.round(7.3 * MIB),
    format: 'eml',
  },
]

route('GET', P('/api/offline/:id/import/detect'), () => json(DEMO_ARCHIVES))
route('POST', P('/api/offline/:id/import/local-path'), (_m, _p, body) => {
  const archive = DEMO_ARCHIVES.find((entry) => entry.path === body?.path)
  if (!archive) return json({ status: 'error', message: 'That archive is no longer available.' }, 404)
  const mailbox = String(body?.mailbox || '').trim() || 'Imported'
  return json(archive.client === 'thunderbird'
    ? { imported: 214, skipped_duplicates: 9, failed: 1, mailbox, errors: [{ record: 87, message: 'Message has no headers.' }] }
    : { imported: 96, skipped_duplicates: 3, failed: 0, mailbox, errors: [] })
})

// ── Dispatch ──

async function handle(request, url) {
  sendDueMessages()
  const method = request.method.toUpperCase()
  const path = url.pathname

  let body = null
  if (method !== 'GET' && method !== 'HEAD' && request.headers.get('Content-Type') !== 'application/octet-stream') {
    try {
      const raw = await request.clone().text()
      body = raw ? JSON.parse(raw) : null
    } catch {
      // Binary or non-JSON bodies (attachment uploads) reach handlers as null.
      body = null
    }
  }

  for (const entry of ROUTES) {
    if (entry.method !== method) continue
    const match = entry.pattern.exec(path)
    if (!match) continue
    // Handlers see only the captures: params[0] is the account id, params[1]
    // the resource id.
    return entry.handler(method, match.slice(1), body, url, request)
  }

  return json({ status: 'error', message: `No mock route for ${method} ${path}` }, 404)
}

let installed = false

export function installMockApi() {
  if (installed) return
  installed = true

  const realFetch = window.fetch.bind(window)

  window.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init)
    let url
    try {
      url = new URL(request.url, window.location.origin)
    } catch {
      return realFetch(input, init)
    }

    if (url.origin !== 'https://guvercin-demo.invalid' && !url.pathname.startsWith('/api/')) return realFetch(input, init)

    // A touch of latency keeps the loading states in the UI visible, the way
    // they are against a real IMAP server.
    request.signal.throwIfAborted()
    await delay(LATENCY_MS)
    request.signal.throwIfAborted()
    try {
      return await handle(request, url)
    } catch (error) {
      console.error('[mock-api]', request.method, url.pathname, error)
      return json({ status: 'error', message: error?.message || 'Mock API error' }, 500)
    }
  }
}
