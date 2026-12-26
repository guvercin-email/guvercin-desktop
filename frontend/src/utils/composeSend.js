import { normalizeComposeDraft, parseComposeBody, parseComposeRecipients } from './compose.js'

function prefixSubject(prefix, subject) {
  const baseSubject = (subject || '(No Subject)').trim()
  const lower = baseSubject.toLowerCase()
  const prefixLower = `${prefix}`.trim().toLowerCase()
  if (!prefixLower) return baseSubject
  if (lower.startsWith(`${prefixLower} `)) return baseSubject
  return `${prefix} ${baseSubject}`.trim()
}

function dedupeEmails(values) {
  const seen = new Set()
  return (values || []).filter((value) => {
    const email = `${value || ''}`.trim()
    const key = email.toLowerCase()
    if (!email || seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function stripSelf(recipients, selfEmail) {
  const self = `${selfEmail || ''}`.trim().toLowerCase()
  if (!self) return recipients
  return recipients.filter((addr) => `${addr || ''}`.trim().toLowerCase() !== self)
}

function buildReplyHeaders({ messageId, references }) {
  const msgId = `${messageId || ''}`.trim()
  if (!msgId) return []
  const refs = `${references || ''}`.trim()
  const nextRefs = refs ? `${refs} ${msgId}` : msgId
  return [
    { name: 'In-Reply-To', value: msgId },
    { name: 'References', value: nextRefs },
  ]
}

const CONFIRM_PREVIEW_LIMIT = 8

// One id per compose session. The backend queues a given id once, so a
// retry after an ambiguous failure (the server committed, the response was
// lost) cannot send the message twice.
export function newComposeSubmissionId() {
  const cryptoApi = globalThis.crypto
  if (typeof cryptoApi?.randomUUID === 'function') return cryptoApi.randomUUID()
  const bytes = new Uint8Array(16)
  cryptoApi.getRandomValues(bytes)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

// Returns the draft with a submission id, keeping one it already has.
export function withComposeSubmissionId(draft) {
  const existing = typeof draft?.submissionId === 'string' ? draft.submissionId.trim() : ''
  return existing ? draft : { ...draft, submissionId: newComposeSubmissionId() }
}

// Text of the "send N separate messages?" confirmation shown before bulk
// replies and multi-message forwards, with a short preview of the targets.
// Returns '' when there is nothing to confirm.
export function bulkSendConfirmMessage(t, normalized, context = {}) {
  const preview = (targets, total, sender) => {
    const lines = targets.slice(0, CONFIRM_PREVIEW_LIMIT).map((target) => (
      `- ${`${sender(target) || ''}`.trim() || t('Unknown sender')} :: ${`${target?.subject || ''}`.trim() || t('(No Subject)')}`
    ))
    if (total > CONFIRM_PREVIEW_LIMIT) lines.push(t('…and {{count}} more', { count: total - CONFIRM_PREVIEW_LIMIT }))
    return lines.join('\n')
  }
  if (context?.type === 'forward_many') {
    const count = Number(context?.count) || 0
    if (count <= 1) return ''
    const targets = Array.isArray(normalized?.forwardTargets) ? normalized.forwardTargets : []
    return `${t('Send {{count}} separate forwards?', { count })}\n\n${preview(targets, count, (target) => target?.from)}`
  }
  const targets = Array.isArray(normalized?.bulkReplyTargets) ? normalized.bulkReplyTargets : []
  if (targets.length === 0) return ''
  return `${t('Send {{count}} separate replies?', { count: targets.length })}\n\n${preview(targets, targets.length, (target) => target?.address)}`
}

export async function queueComposeSend({
  draft,
  accountEmail = '',
  queueAction,
  confirm,
}) {
  const normalized = normalizeComposeDraft(withComposeSubmissionId(draft))
  const { submissionId } = normalized

  const forwardCount = Array.isArray(normalized.forwardTargets) ? normalized.forwardTargets.length : 0
  const bulkReplyCount = Array.isArray(normalized.bulkReplyTargets) ? normalized.bulkReplyTargets.length : 0

  if (bulkReplyCount > 0) {
    if (typeof confirm === 'function') {
      const ok = await confirm(normalized)
      if (!ok) return false
    }

    const options = normalized.bulkReplyOptions || { mode: 'reply', includeQuote: true }
    const basePayload = parseComposeBody(normalized, accountEmail)

    for (const [index, target] of normalized.bulkReplyTargets.entries()) {
      const replyTo = `${target.address || ''}`.trim()
      if (!replyTo) continue

      const mode = options.mode || 'reply'
      let toList = [replyTo]
      let ccList = []

      if (mode === 'reply_all') {
        toList = dedupeEmails([replyTo, ...parseComposeRecipients(target.recipientTo)])
        ccList = dedupeEmails(parseComposeRecipients(target.cc))
        toList = stripSelf(toList, accountEmail)
        ccList = stripSelf(ccList, accountEmail).filter((addr) => !toList.some((t) => t.toLowerCase() === addr.toLowerCase()))
      }

      const subject = prefixSubject('Re:', target.subject || '')
      const headers = buildReplyHeaders({ messageId: target.messageId, references: target.references })

      const messageDraft = {
        ...normalized,
        toRecipients: toList,
        ccRecipients: ccList,
        bccRecipients: [],
        subject,
      }

      const payload = parseComposeBody(messageDraft, accountEmail)
      payload.attachments = basePayload.attachments || payload.attachments

      if (options.includeQuote !== false && target.quote) {
        payload.body_text = `${payload.body_text || ''}\n\n${target.quote}`.trim()
      }

      payload.headers = headers
      payload.post_send = { mark_answered: { uid: target.uid, mailbox: target.mailbox } }
      payload.submission_id = `${submissionId}:${index}`

      await queueAction('send', null, payload, null, target.uidValidity ?? 0)
    }

    return true
  }

  if (forwardCount > 0) {
    const recipientsPayload = parseComposeBody(normalized, accountEmail)
    const recipientCount = recipientsPayload.to.length + recipientsPayload.cc.length + recipientsPayload.bcc.length
    if (recipientCount === 0) {
      throw new Error('Please add at least one recipient.')
    }

    if (forwardCount > 1 &&
        (typeof confirm !== 'function' || !(await confirm(normalized, { type: 'forward_many', count: forwardCount })))) {
      return false
    }

    const forwardOptions = normalized.forwardOptions || { subjectPrefix: 'Fwd:', forwardStyle: 'copy' }
    const forwardPayload = {
      to: recipientsPayload.to,
      cc: recipientsPayload.cc,
      bcc: recipientsPayload.bcc,
      subject_prefix: forwardOptions.subjectPrefix || 'Fwd:',
      forward_style: forwardOptions.forwardStyle || 'copy',
      subject: `${normalized.subject || ''}`.trim(),
      format: recipientsPayload.format,
      body_text: recipientsPayload.body_text,
      body_html: recipientsPayload.body_html,
      attachments: recipientsPayload.attachments,
      submission_id: submissionId,
    }

    if (forwardCount > 1) {
      await queueAction('forward_many', null, {
        ...forwardPayload,
        targets: normalized.forwardTargets.map(({ uid, mailbox, uidValidity }) => ({
          uid, mailbox, uid_validity: uidValidity,
        })),
      })
      return true
    }
    const target = normalized.forwardTargets[0]
    await queueAction('forward', target.uid, forwardPayload, target.mailbox, target.uidValidity ?? 0)
    return true
  }

  const payload = parseComposeBody(normalized, accountEmail)
  if (payload.to.length + payload.cc.length + payload.bcc.length === 0) {
    throw new Error('Please add at least one recipient.')
  }

  if (Array.isArray(normalized.extraHeaders) && normalized.extraHeaders.length > 0) {
    payload.headers = normalized.extraHeaders
  } else if (normalized.replyContext?.messageId) {
    // A reply reopened from a saved draft may only carry its reply context;
    // rebuild the threading headers from it instead of sending unthreaded.
    payload.headers = buildReplyHeaders(normalized.replyContext)
  }
  if (normalized.replyContext?.uid && normalized.replyContext?.mailbox) {
    payload.post_send = { mark_answered: { uid: normalized.replyContext.uid, mailbox: normalized.replyContext.mailbox } }
  }

  payload.submission_id = submissionId
  await queueAction('send', null, payload, null, normalized.replyContext?.uidValidity)
  return true
}
