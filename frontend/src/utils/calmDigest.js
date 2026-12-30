/**
 * Calm notification pacing.
 *
 * Each account shows at most one mail banner per digest window. The first
 * arrival is announced at once and opens a fixed window; whatever else arrives
 * before it closes is held back and announced together. Messages that arrive in
 * the same poll already form one group.
 */

/**
 * @param {object} options
 * @param {(accountId: string) => number} options.windowSeconds window length; 0 turns bundling off
 * @param {(accountId: string, message: object) => boolean} options.qualifies
 *   the notification decision, asked on arrival and again at delivery
 * @param {(accountId: string, messages: object[]) => unknown} options.deliver
 *   shows one banner; resolves to false when nothing was shown
 */
export function createCalmDigest({ windowSeconds, qualifies, deliver }) {
  const windows = new Map()

  const forget = (accountId) => {
    clearTimeout(windows.get(accountId)?.timer)
    windows.delete(accountId)
  }

  const show = async (accountId, messages) => {
    try {
      return await deliver(accountId, messages)
    } catch {
      return false
    }
  }

  const announce = async (accountId, messages) => {
    const seconds = windowSeconds(accountId)
    if (!seconds) {
      for (const message of messages) void show(accountId, [message])
      return
    }
    const current = { pending: [], timer: setTimeout(() => flush(accountId), seconds * 1000) }
    windows.set(accountId, current)
    const shown = await show(accountId, messages)
    // A banner nobody saw (window focused, no permission) must not delay the next one.
    if (shown === false && windows.get(accountId) === current && !current.pending.length) forget(accountId)
  }

  const flush = (accountId) => {
    const { pending } = windows.get(accountId)
    windows.delete(accountId)
    const messages = pending.filter((message) => qualifies(accountId, message))
    if (messages.length) void announce(accountId, messages)
  }

  return {
    add(accountId, arrivals) {
      const messages = arrivals.filter((message) => qualifies(accountId, message))
      if (!messages.length) return
      const current = windows.get(accountId)
      if (current) current.pending.push(...messages)
      else void announce(accountId, messages)
    },
    /** Drops held messages that were read, moved or deleted in the meantime. */
    reconcile(accountId, mails, pageSize) {
      const current = windows.get(accountId)
      if (current?.pending.length) {
        current.pending = current.pending.filter(({ link }) => isStillUnread(link, mails, pageSize))
      }
    },
    forget,
    dispose() {
      for (const accountId of [...windows.keys()]) forget(accountId)
    },
  }
}

function isStillUnread(link, mails, pageSize) {
  const uid = Number(link.uid)
  const uidOf = (mail) => Number(mail.uid ?? mail.id)
  const current = mails.find((mail) => uidOf(mail) === uid)
  if (current) {
    const validity = Number(current.uidValidity ?? current.uid_validity) || null
    return current.seen !== true && validity === link.uidValidity
  }
  // A full page of newer mail may simply have pushed the message off the list.
  return mails.length >= pageSize && mails.every((mail) => uidOf(mail) > uid)
}

const MAX_SENDERS = 3

/** Banner text for several messages. Without previews it only gives the count. */
export function digestText(messages, { showPreview, t }) {
  const summary = t('{{count}} new messages', { count: messages.length })
  if (!showPreview) return { title: 'guvercin', body: summary }
  const senders = [...new Set(messages.map(({ mail }) => (
    `${mail.from_name || mail.name || mail.from || mail.address || ''}`.trim()
  )).filter(Boolean))]
  const body = senders.slice(0, MAX_SENDERS).join(', ')
  return { title: summary, body: senders.length > MAX_SENDERS ? `${body}, …` : body }
}
