import { effectiveStatus, daysWaiting } from '../utils/waitingApi.js'
import { BACKUP_INTERVALS, BACKUP_PASSPHRASE_MAX_BYTES, clampBackupRetention } from '../utils/backupApi.js'
import { normalizeComposeRecipients } from '../utils/compose.js'
import { previewSnippet, WAITING_SEEDS } from './data.js'
import { store, newId } from './store.js'

const DAY = 86_400_000
const MINUTE = 60_000
const nowIso = () => new Date().toISOString()
const noContent = () => new Response(null, { status: 204 })
const fold = (value) => String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
const matchesText = (value, query) => fold(value).includes(fold(query))
const references = (preview) => [preview.in_reply_to, preview.references].join(' ').match(/<[^>]+>/g) || []
const newestFirst = (a, b) => Date.parse(b.preview.date) - Date.parse(a.preview.date)

function ruleMatcher(expression) {
  const tokens = expression?.match(/(?:[^\s"]|"[^"]*")+/g) || []
  const groups = [[]]
  let negate = false
  for (const token of tokens) {
    if (/^OR$/i.test(token)) {
      groups.push([])
    } else if (/^NOT$/i.test(token)) {
      negate = !negate
    } else if (!/^AND$/i.test(token)) {
      const [, field, term] = /^(?:(\w+):)?("?[^"]+"?)$/.exec(token) || []
      if (!term) return () => false
      groups.at(-1).push({ field: field?.toLowerCase(), query: term.replace(/^"|"$/g, ''), negate })
      negate = false
    }
  }
  return ({ preview, content }) => {
    const fields = {
      from: `${preview.name} ${preview.address}`,
      subject: preview.subject,
      to: preview.recipient_to,
      cc: content.cc,
      body: content.plain_body,
    }
    return groups.some((group) => group.length && group.every(({ field, query, negate }) => {
      const value = field ? fields[field] : Object.values(fields).join(' ')
      return typeof value === 'string' && matchesText(value, query) !== negate
    }))
  }
}

function ruleSample({ mailbox, preview }) {
  return {
    uid: preview.id, uid_validity: preview.uid_validity, folder: mailbox,
    sender_address: preview.address, subject: preview.subject,
  }
}

function registerRules(add, { json, notFound, mailsIn, applyAction }) {
  const activity = []
  const order = () => [...store.rules].sort((a, b) => a.position - b.position || a.id - b.id)
  const find = (id) => store.rules.find((rule) => String(rule.id) === String(id))
  const base = '/api/rules/:id'
  const offline = '/api/offline/:id/rules'
  add('GET', base, () => json(order()))
  add('POST', base, (_m, _p, body) => {
    const position = body?.position ?? (order().at(-1)?.position ?? -1) + 1
    const rule = { enabled: true, ...body, position, id: newId() }
    store.rules.push(rule)
    return json(rule)
  })
  add('PUT', `${base}/:ruleId`, (_m, [, id], body) => {
    const rule = find(id)
    return rule ? json(Object.assign(rule, body, { id: rule.id })) : notFound('Rule not found')
  })
  add('DELETE', `${base}/:ruleId`, (_m, [, id]) => {
    const removed = find(id)
    if (!removed) return notFound('Rule not found')
    store.rules = store.rules.filter((rule) => rule !== removed)
    return json({ status: 'ok' })
  })
  add('POST', `${base}/preview`, (_m, _p, body) => {
    const rules = (body?.rule ? [body.rule] : order().filter((rule) => rule.enabled))
      .map((rule) => [rule, ruleMatcher(rule.expression)])
    const mails = mailsIn(body?.mailbox || 'INBOX').sort(newestFirst).slice(0, body?.limit || 100)
    const matches = mails.flatMap((mail) => {
      const result = []
      for (const [rule, test] of rules) {
        if (!test(mail)) continue
        result.push(rule)
        if (rule.stop_processing) break
      }
      return result.length ? [{ ...ruleSample(mail), rule_ids: result.map((rule) => rule.id).filter(Boolean),
        actions: result.flatMap((rule) => rule.actions || []) }] : []
    })
    return json({ scanned: mails.length, matches })
  })
  add('GET', `${offline}/activity`, (_m, _p, _b, url) =>
    json(activity.slice(0, Number(url.searchParams.get('limit')) || 20)))
  add('POST', `${offline}/apply`, (_m, _p, body) => {
    const rule = find(body?.rule_id)
    if (!rule) return notFound('Rule not found')
    const mailbox = body?.mailbox || 'INBOX'
    const dry_run = body?.dry_run !== false
    const mails = mailsIn(mailbox).sort(newestFirst)
    const matches = mails.filter(ruleMatcher(rule.expression))
    const samples = matches.slice(0, 5).map(ruleSample)
    if (!dry_run) {
      for (const mail of matches) {
        for (const { type, folder, label } of rule.actions || []) {
          const action_type = { move_to_folder: 'move', add_label: 'label_add', mark_read: 'mark_read' }[type] || type
          applyAction({ action_type, target_uid: mail.preview.id, target_folder: mail.mailbox,
            payload: { destination: folder, label } })
        }
        activity.unshift({ id: newId(), rule_id: rule.id, rule_name: rule.name, subject: mail.preview.subject,
          // Same format as the backend's rule_activity_log.
          action_summary: (rule.actions || []).map(({ type, folder, label }) => (
            type === 'move_to_folder' ? `${type}:${folder}` : type === 'add_label' ? `${type}:${label}` : type
          )).join(', '),
          source: 'manual', applied_at: nowIso() })
      }
    }
    return json({ rule_id: rule.id, rule_name: rule.name, mailbox, dry_run,
      scanned: mails.length, matched: matches.length, applied: dry_run ? 0 : matches.length, samples })
  })
}

function registerFolders(add, { json, notFound }) {
  const unsubscribed = new Set()
  for (const action of ['create', 'rename', 'empty', 'delete', 'subscribe']) {
    add('POST', `/api/folders/:id/${action}`, (_m, _p, body) => {
      const name = body?.name?.trim()
      const newName = body?.new_name?.trim()
      const badRequest = (message) => json({ message }, 400)
      if (!name) return badRequest('A folder name is required.')
      if (action === 'create') {
        if (store.mailboxes.includes(name)) return badRequest('This folder already exists.')
        store.mailboxes.push(name)
        return noContent()
      }
      if (!store.mailboxes.includes(name)) return notFound('Folder not found')
      const within = (mailbox) => mailbox === name || mailbox.startsWith(`${name}/`)
      if (action === 'subscribe') {
        if (body.subscribed) unsubscribed.delete(name)
        else unsubscribed.add(name)
        store.unsubscribedFolders = [...unsubscribed]
      } else if (action === 'rename') {
        if (!newName || store.mailboxes.includes(newName) || within(newName)) return badRequest('Choose a different folder name.')
        const rename = (path) => within(path) ? newName + path.slice(name.length) : path
        store.mailboxes = store.mailboxes.map(rename)
        store.roles = Object.fromEntries(Object.entries(store.roles).map(([folder, role]) => [rename(folder), role]))
        for (const mail of store.mails) mail.mailbox = rename(mail.mailbox)
        const subscriptions = [...unsubscribed].map(rename)
        unsubscribed.clear()
        subscriptions.forEach((folder) => unsubscribed.add(folder))
        store.unsubscribedFolders = subscriptions
      } else if (action === 'empty') {
        if (!body.confirm) return badRequest('Confirm that the folder should be emptied.')
        store.mails = store.mails.filter((mail) => mail.mailbox !== name)
      } else {
        if (Object.keys(store.roles).some(within)) return badRequest('This folder is required by the demo.')
        store.mailboxes = store.mailboxes.filter((folder) => !within(folder))
        store.mails = store.mails.filter((mail) => !within(mail.mailbox))
        for (const folder of unsubscribed) if (within(folder)) unsubscribed.delete(folder)
        store.unsubscribedFolders = [...unsubscribed]
      }
      return noContent()
    })
  }
}

function registerReminders(add, { json, naiveMs, calendarInstances }) {
  const fired = new Set()
  const health = (rows, backend) => ({ backend, total: rows.length, pendingChanges: 0, pendingDeletes: 0,
    lastRemoteChangeMs: null, lastLocalChangeMs: null })
  add('GET', '/api/calendar/:id/sync-health', () => json({
    accountId: store.accountId, mailLastSync: store.lastSyncAt, healthy: true, totalPending: 0,
    events: health(store.events, store.calendarBackend), todos: health(store.tasks, store.tasksBackend),
    contacts: health(store.contacts, store.contactsBackend),
  }))
  add('GET', '/api/calendar/:id/reminders/due', (_m, _p, _b, url) => {
    const now = new Date()
    const nowMs = Number(url.searchParams.get('now_ms')) || (now.getTime() - now.getTimezoneOffset() * MINUTE)
    const windowMinutes = Math.min(1440, Math.max(1, Number(url.searchParams.get('window_minutes')) || 15))
    const until = nowMs + windowMinutes * MINUTE
    const reminders = []
    const collect = (entry, from) => {
      if (entry.fireAtMs >= from && entry.fireAtMs <= until && !fired.has(entry.key)) reminders.push(entry)
    }
    for (const { id, card } of store.tasks) {
      if (!card.due || card.completed) continue
      const due = naiveMs(card.hasDueTime ? card.due : `${card.due.slice(0, 10)}T09:00`)
      if (due === null) continue
      collect({ key: `task:${id}@${due}`, kind: 'task', itemId: id, title: card.title, fireAtMs: due,
        startMs: due, minutesBefore: 0, allDay: !card.hasDueTime, location: '' }, nowMs - DAY)
    }
    for (const event of store.events) {
      const offsets = event.card.reminders || []
      if (!offsets.length) continue
      for (const instance of calendarInstances(event, nowMs, until + Math.max(...offsets) * MINUTE)) {
        for (const minutesBefore of offsets) {
          const { card, startMs, instanceKey } = instance
          collect({ key: `event:${instanceKey}:${minutesBefore}`, kind: 'event', itemId: event.id,
            title: card.title, fireAtMs: startMs - minutesBefore * MINUTE, startMs,
            minutesBefore, allDay: card.allDay, location: card.location, instanceKey }, nowMs)
        }
      }
    }
    return json({ nowMs, windowMinutes, reminders: reminders.sort((a, b) => a.fireAtMs - b.fireAtMs) })
  })
  add('POST', '/api/calendar/:id/reminders/ack', (_m, _p, body) => {
    const keys = new Set((body?.reminder_keys || []).filter((key) => /^(event|task):/.test(key)))
    const previous = fired.size
    for (const key of keys) fired.add(key)
    return json({ acknowledged: fired.size - previous, received: keys.size })
  })
}

function archiveMetadata(headers) {
  const labels = (headers.get('x-gmail-labels') || '').split(',').map((label) => label.trim()).filter(Boolean)
  const gmailFlags = new Set(labels.map((label) => label.toLowerCase()))
  const reservedLabels = /^(?:unread|opened|starred|inbox|sent|sent mail|trash|spam|drafts?|all mail|important|muted|snoozed|chats?)$/i
  const mozilla = headers.get('x-mozilla-status') || ''
  const flags = /^[\da-f]{4}$/i.test(mozilla) ? Number.parseInt(mozilla, 16) : null
  return {
    seen: flags !== null ? Boolean(flags & 1) : !gmailFlags.has('unread')
      && (gmailFlags.has('opened') || (headers.get('status') ?? 'R').includes('R')),
    flagged: flags !== null ? Boolean(flags & 4) : gmailFlags.has('starred') || (headers.get('x-status') || '').includes('F'),
    labels: [...new Set(labels.filter((label) => !reservedLabels.test(label)))],
  }
}

function registerMailImport(add, { json }) {
  for (const format of ['mbox', 'eml']) {
    add('POST', `/api/offline/:id/import/${format}`, async (_method, [id], _body, url, request) => {
      const requestedMailbox = url.searchParams.get('mailbox')?.trim() || 'Imported'
      if (id !== String(store.accountId)) return json({ message: 'Account not found.' }, 400)
      const characters = Array.from(requestedMailbox)
      const hasControl = characters.some((char) => {
        const code = char.codePointAt(0)
        return code < 32 || (code >= 127 && code <= 159)
      })
      if (characters.length > 255 || hasControl) {
        return json({ message: 'Invalid target mailbox name.' }, 400)
      }
      const file = await request.blob()
      if (!file.size) return json({ message: 'The mail file is empty.' }, 400)
      if (file.size > 50 * 1024 * 1024) return json({ message: 'The mail file exceeds 50 MiB.' }, 413)
      const mailbox = requestedMailbox.toUpperCase() === 'INBOX' ? 'INBOX' : requestedMailbox
      const summary = { imported: 0, skipped_duplicates: 0, failed: 0, mailbox, errors: [] }
      const source = (await file.text()).replaceAll('\r\n', '\n')
      const records = format === 'mbox' ? source.split(/^From [^\n]*\n/gm) : [source]
      const preamble = format === 'mbox' ? records.shift() : ''
      if (preamble?.trim() || !records.length) {
        summary.failed++
        summary.errors.push({ record: 1, message: 'Missing MBOX envelope.' })
      }

      const knownIds = new Set(store.mails.filter((mail) => mail.mailbox === mailbox)
        .map(({ preview }) => preview.message_id).filter(Boolean))
      for (const [index, record] of records.entries()) {
        const separator = record.indexOf('\n\n')
        const headerText = separator < 0 ? record.trimEnd() : record.slice(0, separator)
        const lines = headerText.replace(/\n[ \t]+/g, ' ').split('\n')
        if (lines.some((line) => !/^[!-9;-~]+:/.test(line))) {
          summary.failed++
          if (summary.errors.length < 25) summary.errors.push({
            record: index + 1 + Number(Boolean(preamble?.trim())),
            message: 'Invalid RFC 5322 message.',
          })
          continue
        }
        const headers = new Map(lines.map((line) => {
          const colon = line.indexOf(':')
          return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()]
        }))
        const messageId = headers.get('message-id') || ''
        if (messageId && knownIds.has(messageId)) {
          summary.skipped_duplicates++
          continue
        }
        if (messageId) knownIds.add(messageId)
        const uid = `local-import-${newId()}`
        const subject = headers.get('subject') || ''
        const date = headers.get('date') || ''
        const from = headers.get('from') || ''
        const address = from.match(/<([^>]+)>/)?.[1] || from
        const name = from === address ? '' : from.slice(0, from.indexOf('<')).trim()
        const body = separator < 0 ? '' : record.slice(separator + 2)
        const plainBody = format === 'mbox' ? body.replace(/^>(>*From )/gm, '$1') : body
        const preview = {
          id: uid, uid_validity: null, message_id: messageId, subject, date, name, address,
          in_reply_to: headers.get('in-reply-to') || '', references: headers.get('references') || '',
          recipient_to: headers.get('to') || '', preview_snippet: previewSnippet(plainBody),
          ...archiveMetadata(headers),
          content_type: headers.get('content-type') || 'text/plain', size: record.length,
        }
        const content = {
          id: uid, uid_validity: null, subject, date, from_name: name, from_address: address, cc: headers.get('cc') || '',
          plain_body: plainBody, html_body: '', attachments: [],
        }
        store.mails.push({ mailbox, preview, content })
        summary.imported++
      }
      if (summary.imported && !store.mailboxes.includes(mailbox)) store.mailboxes.push(mailbox)
      return json(summary)
    })
  }
}

function registerContactTimeline(add, { json, notFound, naiveMs }) {
  add('GET', '/api/contacts/:id/timeline', (_method, [id], _body, { searchParams }) => {
    if (id !== String(store.accountId)) return notFound('Account not found')
    const email = searchParams.get('email')?.trim() || ''
    const requestedLimit = Number(searchParams.get('limit') ?? 20)
    if (email.length > 254 || !/^[^\s\p{Cc}@<>(),;]+@[^\s\p{Cc}@<>(),;]+$/u.test(email)) {
      return json({ message: 'A single email address is required.' }, 400)
    }
    if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 0) {
      return json({ message: 'Invalid timeline limit.' }, 400)
    }
    const limit = Math.max(1, Math.min(100, requestedLimit))
    const normalizedEmail = email.toLowerCase()
    const matchesEmail = (address) => address.trim().toLowerCase() === normalizedEmail

    const mails = store.mails.filter(({ mailbox, preview, content }) => {
      const role = Object.hasOwn(store.roles, mailbox) ? store.roles[mailbox] : mailbox
      if (['trash', 'spam', 'junk', 'drafts'].includes(role.toLowerCase())) return false
      return [preview.address, preview.recipient_to, content.cc].some((header) =>
        normalizeComposeRecipients(header).some(matchesEmail))
    }).sort(newestFirst).slice(0, limit).map(({ mailbox, preview, content }) => ({
      uid: preview.id, mailbox, subject: preview.subject, date: preview.date,
      preview_snippet: preview.preview_snippet || null, seen: preview.seen,
      has_attachments: Boolean(content.attachments.length),
    }))

    const hidden = new Set(store.calendars.filter(({ isVisible }) => isVisible === false).map(({ calendarId }) => calendarId))
    const events = store.events.filter(({ card }) => {
      if (card.status === 'cancelled' || hidden.has(card.calendarId)) return false
      return (card.attendees || []).some(({ email }) => email && matchesEmail(email))
        || (card.description || '').split(/[^\p{L}\p{N}!#$%&'*+\-/=?^_\x60{|}~.@]+/u)
          .some((word) => matchesEmail(word.replace(/\.+$/, '')))
    }).sort((a, b) => naiveMs(b.card.start) - naiveMs(a.card.start) || b.id - a.id)
      .slice(0, limit).map(({ id, card }) => ({
        id, title: card.title, start: card.start, end: card.end, calendar_id: card.calendarId ?? null,
      }))

    return json({ email, mails, events, mail_count: mails.length, event_count: events.length })
  })
}

function registerMailViews(add, { json, notFound, findMail }) {
  const waiting = new Map()
  const viewWaiting = (item) => ({ ...item, status: effectiveStatus(item), days_waiting: daysWaiting(item) })
  for (const { subject, remindInDays } of WAITING_SEEDS) {
    const sent = store.mails.find(({ mailbox, preview }) => mailbox === 'Sent' && preview.subject === subject)?.preview
    if (!sent) continue
    const item = { id: newId(), mailbox: 'Sent', uid: sent.id, message_id: sent.message_id, subject,
      recipients: sent.recipient_to, sent_at: sent.date, status: 'waiting', resolved_at: null,
      remind_after: new Date(Date.now() + remindInDays * DAY).toISOString() }
    waiting.set(String(item.id), item)
  }
  add('GET', '/api/waiting/:id', (_m, _p, _b, url) => {
    const status = url.searchParams.get('status')
    const items = [...waiting.values()].map((item) => {
      const reply = item.status === 'waiting' && item.message_id && store.mails.find(({ preview }) =>
        Date.parse(preview.date) > Math.max(Date.parse(item.sent_at) || 0, Date.parse(item.resolved_at) || 0)
        && preview.address !== store.account.email_address && references(preview).includes(item.message_id))
      if (reply) Object.assign(item, { status: 'resolved', resolved_at: nowIso() })
      return viewWaiting(item)
    })
    return json({ items: status ? items.filter((item) => item.status === status) : items })
  })
  add('POST', '/api/waiting/:id', (_m, _p, body) => {
    const { uid, mailbox } = body || {}
    if (!uid || !mailbox) return json({ message: 'A mailbox and message are required.' }, 400)
    const previous = [...waiting.values()].find((item) => item.uid === uid && item.mailbox === mailbox)
    if (previous) return json(viewWaiting(previous))
    const preview = findMail(uid, mailbox)?.preview
    const item = { id: newId(), mailbox, uid, message_id: body.message_id || preview?.message_id || '',
      subject: body.subject || preview?.subject || '', recipients: body.recipients || preview?.recipient_to || '',
      sent_at: body.sent_at || preview?.date || nowIso(), status: 'waiting', resolved_at: null,
      remind_after: body.remind_after || new Date(Date.now() + 3 * DAY).toISOString() }
    waiting.set(String(item.id), item)
    return json(viewWaiting(item), 201)
  })
  add('PATCH', '/api/waiting/:id/:item', (_m, [, id], body) => {
    const item = waiting.get(id)
    if (!item) return notFound('Waiting item not found')
    if (body?.status === 'resolved' || body?.status === 'waiting') {
      Object.assign(item, { status: body.status, resolved_at: nowIso() })
    }
    if (body?.remind_after) item.remind_after = body.remind_after
    if (Number.isFinite(body?.snooze_days)) {
      item.remind_after = new Date(Date.now() + Math.max(1, Math.min(365, body.snooze_days)) * DAY).toISOString()
    }
    return json(viewWaiting(item))
  })
  add('DELETE', '/api/waiting/:id/:item', (_m, [, id]) => waiting.delete(id) ? noContent() : notFound('Waiting item not found'))

  add('GET', '/api/offline/:id/threads/by-message', (_m, _p, _b, url) => {
    const { searchParams } = url
    const anchor = findMail(searchParams.get('uid'), searchParams.get('mailbox'))
    if (!anchor) return notFound('Message not found')
    const related = new Set([anchor])
    const ids = new Set()
    const link = ({ preview }) => {
      for (const id of [preview.message_id, ...references(preview)]) if (id) ids.add(id)
    }
    link(anchor)
    let previousSize
    do {
      previousSize = related.size
      for (const mail of store.mails) {
        if ([mail.preview.message_id, ...references(mail.preview)].some((id) => ids.has(id))) {
          related.add(mail)
          link(mail)
        }
      }
    } while (related.size > previousSize)

    const messages = [...related].sort((a, b) => newestFirst(b, a)).map(({ mailbox, preview, content }) => ({
      mailbox, uid: preview.id, uid_validity: preview.uid_validity, message_id: preview.message_id,
      subject: preview.subject, from: { name: preview.name, address: preview.address }, to: preview.recipient_to,
      date: preview.date, date_ms: Date.parse(preview.date), snippet: content.plain_body.slice(0, 150),
      is_sent: mailbox === 'Sent' || preview.address === store.account.email_address, is_unread: !preview.seen,
      has_attachments: !!content.attachments.length, is_anchor: preview.id === anchor.preview.id && mailbox === anchor.mailbox,
      folders: [mailbox], matched_by: 'references',
    }))
    return json({ anchor: { mailbox: anchor.mailbox, uid: anchor.preview.id }, subject: anchor.preview.subject,
      messages, folders: [...new Set(messages.map((message) => message.mailbox))], truncated: false })
  })

  add('GET', '/api/offline/:id/attachments', (_m, _p, _b, { searchParams: params }) => {
    const category = params.get('category') || 'all'
    const search = params.get('search') || ''
    const sender = params.get('sender') || ''
    const minSize = Number(params.get('min_size')) || 0
    const limit = Math.max(1, Math.min(100, Number(params.get('limit')) || 50))
    const offset = Math.max(0, Number(params.get('offset')) || 0)
    const rows = [...store.mails].sort(newestFirst).flatMap(({ mailbox, preview, content }) =>
      content.attachments.filter((file) => !file.is_inline).map((file) => ({
        account_id: store.accountId, mailbox, uid: preview.id, uid_validity: preview.uid_validity,
        attachment_id: file.id, filename: file.filename, content_type: file.content_type, size_bytes: file.size,
        sender_name: preview.name, sender_address: preview.address, subject: preview.subject, date: preview.date,
        category: attachmentCategory(file),
      }))).filter((row) => (category === 'all' || row.category === category) && row.size_bytes >= minSize
        && [row.filename, row.subject, row.sender_name, row.sender_address].some((value) => matchesText(value, search))
        && [row.sender_name, row.sender_address].some((value) => matchesText(value, sender)))
    return json({ attachments: rows.slice(offset, offset + limit), next_offset: offset + limit < rows.length ? offset + limit : null })
  })
}

function attachmentCategory({ content_type: type, filename }) {
  if (type.startsWith('image/')) return 'images'
  if (/\.(zip|gz|tar|rar|7z)$/i.test(filename)) return 'archives'
  if (type.startsWith('text/') || /\.(pdf|docx?|xlsx?|pptx?|od[tsp])$/i.test(filename)) return 'documents'
  return 'other'
}

function registerBackup(add, { json, collections }) {
  const backups = new Map()
  add('POST', '/api/backup/export', async (_m, _p, body) => {
    if (!body?.passphrase) return json({ message: 'Enter a passphrase.' }, 400)
    const token = crypto.randomUUID()
    const rules = structuredClone(store.rules)
    const records = structuredClone({ identities: collections.identities, 'saved-searches': collections['saved-searches'] })
    const summary = { version: 1, created_at: nowIso(), account_count: 1, rules_count: rules.length,
      saved_searches_count: records['saved-searches'].length, identities_count: records.identities.length, signatures_count: 0 }
    // The downloaded file is an opaque reference to a snapshot in this tab.
    const backup_base64 = btoa(`guvercin-demo-backup:${token}`)
    backups.set(backup_base64, { summary, rules, records, clientSettings: body.client_settings,
      passphraseDigest: await backupDigest(token, body.passphrase), token })
    return json({ filename: 'Guvercin-demo.guvercin-backup', backup_base64, summary })
  })
  for (const operation of ['inspect', 'restore']) {
    add('POST', `/api/backup/${operation}`, async (_m, _p, body) => {
      const backup = backups.get(body?.backup_base64)
      if (!backup) return json({ message: 'Choose a demo backup exported in this tab.' }, 400)
      if (backup.passphraseDigest !== await backupDigest(backup.token, body.passphrase)) {
        return json({ message: 'Incorrect backup passphrase.' }, 400)
      }
      if (operation === 'inspect') return json(backup.summary)
      store.rules = structuredClone(backup.rules)
      Object.assign(collections, structuredClone(backup.records))
      return json({ summary: backup.summary, restored_accounts: [{ account_id: store.accountId, email: store.account.email_address }],
        missing_accounts: [], client_settings: backup.clientSettings ?? null })
    })
  }
}

// Automatic backups in demo mode: the schedule lives in this tab and a run
// only records its outcome. Nothing is written to disk.
function registerBackupSchedule(add, { json }) {
  const defaultDir = '~/.guvercin/databases/backups'
  const schedule = {
    enabled: false, interval: 'daily', retention_count: 5, backup_dir: '', mode: 'lightweight',
    last_run_at: null, last_status: null, last_error: null, last_file: null, has_passphrase: false,
  }
  const nextAfterRun = () => {
    const last = new Date(schedule.last_run_at)
    if (schedule.last_status === 'failed') return new Date(last.getTime() + 60 * MINUTE)
    if (schedule.interval !== 'monthly') return new Date(last.getTime() + (schedule.interval === 'weekly' ? 7 : 1) * DAY)
    const day = last.getUTCDate()
    last.setUTCMonth(last.getUTCMonth() + 2, 0)
    last.setUTCDate(Math.min(day, last.getUTCDate()))
    return last
  }
  const view = () => {
    let next = null
    if (schedule.enabled) {
      next = schedule.last_run_at ? nextAfterRun().toISOString() : nowIso()
    }
    return { ...schedule, backup_dir: schedule.backup_dir || defaultDir, default_backup_dir: defaultDir, next_run_at: next }
  }
  add('GET', '/api/backup/schedule', () => json(view()))
  add('PUT', '/api/backup/schedule', (_m, _p, body) => {
    const dir = String(body?.backup_dir ?? '').trim()
    const passphrase = body?.passphrase
    const absolute = dir.startsWith('/') || /^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/i.test(dir)
    if (dir && (!absolute || dir.includes('\0') || new TextEncoder().encode(dir).length > 4096)) {
      return json({ message: 'Choose an absolute folder path for automatic backups.' }, 400)
    }
    if (passphrase != null && (typeof passphrase !== 'string' || !passphrase
      || new TextEncoder().encode(passphrase).length > BACKUP_PASSPHRASE_MAX_BYTES)) {
      return json({ message: 'A backup passphrase of 1 to 1024 bytes is required.' }, 400)
    }
    if (body?.enabled && !passphrase && !schedule.has_passphrase) {
      return json({ message: 'Set a backup passphrase to turn on automatic backups.' }, 400)
    }
    Object.assign(schedule, {
      enabled: Boolean(body?.enabled),
      interval: BACKUP_INTERVALS.includes(body?.interval) ? body.interval : 'daily',
      retention_count: clampBackupRetention(body?.retention_count ?? 5),
      backup_dir: dir,
      mode: body?.mode === 'full' ? 'full' : 'lightweight',
      has_passphrase: Boolean(body?.enabled) && (schedule.has_passphrase || Boolean(passphrase)),
    })
    return json(view())
  })
  add('POST', '/api/backup/schedule/run-now', () => {
    const at = new Date()
    schedule.last_run_at = at.toISOString()
    if (!schedule.has_passphrase) {
      Object.assign(schedule, { last_status: 'failed', last_error: 'Set a backup passphrase to turn on automatic backups.' })
      return json({ message: schedule.last_error }, 400)
    }
    const stamp = at.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
    Object.assign(schedule, {
      last_status: 'success', last_error: null,
      last_file: `${schedule.backup_dir || defaultDir}/Guvercin-auto-${stamp}.guvercin-backup`,
    })
    return json(view())
  })
}

async function backupDigest(token, passphrase) {
  const bytes = new TextEncoder().encode(JSON.stringify([token, passphrase]))
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toString()
}

export function registerWorkflowRoutes(add, helpers) {
  registerRules(add, helpers)
  registerFolders(add, helpers)
  registerReminders(add, helpers)
  registerMailViews(add, helpers)
  registerMailImport(add, helpers)
  registerContactTimeline(add, helpers)
  registerBackup(add, helpers)
  registerBackupSchedule(add, helpers)
  add('GET', '/api/security/diagnostics', () => helpers.json({
    schema_version: 1, generated_at: nowIso(), app_version: '0.5.0-demo',
    platform: { os: 'browser', arch: 'unknown' },
    encryption: { enabled: false, data_encrypted: false, pending_migration_count: 0 },
    accounts: { total: 1, by_provider: { demo: 1 } },
  }))
}
