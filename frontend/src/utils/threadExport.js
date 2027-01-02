import { apiFetch, sanitizeDownloadFilename } from './api.js'
import { fetchMessagePage } from './listApi.js'
import { mailboxIdentity, mailQuery } from './mailIdentity.js'

const MAX_MESSAGES = 30
const MAX_BYTES = 256 * 1024
const encoder = new TextEncoder()

function messageIds(value = '') {
    const ids = Array.from(value.matchAll(/<\s*([^<>\s]+)\s*>/g), match => match[1])
    if (!ids.length && /^[^<>\s]+@[^<>\s]+$/.test(value.trim())) ids.push(value.trim())
    return ids.map(id => id.toLowerCase())
}

// A subject match can bring a second reference tree into the thread. Rebuild
// the connected component from the actual cached headers before reading bodies.
export function referenceChain(headers) {
    const candidates = headers.map(({ message, row }) => ({
        message,
        ids: [row.message_id, row.references, row.in_reply_to].flatMap(value => messageIds(value || '')),
    }))
    const connected = new Set()
    const ids = new Set()
    let changed
    do {
        changed = false
        for (const item of candidates) {
            if (connected.has(item.message) || item.message.matchedBy === 'subject') continue
            if (!item.message.isAnchor && !item.ids.some(id => ids.has(id))) continue
            connected.add(item.message)
            item.ids.forEach(id => ids.add(id))
            changed = true
        }
    } while (changed)
    return [...connected].sort((a, b) => a.dateMs - b.dateMs
        || mailboxIdentity(a.mailbox).localeCompare(mailboxIdentity(b.mailbox))
        || a.uid.localeCompare(b.uid) || a.uidValidity - b.uidValidity)
}

async function mapLimited(items, signal, read) {
    const results = []
    let next = 0
    async function worker() {
        while (next < items.length) {
            signal.throwIfAborted()
            const index = next++
            results[index] = await read(items[index])
        }
    }
    try {
        await Promise.all(Array.from({ length: Math.min(3, items.length) }, worker))
    } catch (error) {
        // Other workers may still be finishing a request. Stop their queues.
        next = items.length
        throw error
    }
    signal.throwIfAborted()
    return results
}

async function verifiedHeader(accountId, message, signal) {
    // v2 sorts by (date_ms, uid) descending, with an exclusive string
    // cursor. Seek immediately above the UID, then require an exact match.
    const { rows: [row] } = await fetchMessagePage(accountId, {
        mailbox: message.mailbox, limit: 1, includeTotal: false, signal,
        cursor: { cursor_ts: message.dateMs, cursor_uid: message.uid + '!' },
    })
    if (!row || String(row.id) !== message.uid || row.date_ms !== message.dateMs
        || (row.uid_validity ?? null) !== message.uidValidity
        || (row.message_id || '').trim() !== message.messageId
        || (row.mailbox && mailboxIdentity(row.mailbox) !== mailboxIdentity(message.mailbox))) {
        throw new Error('Conversation changed')
    }
    return { message, row }
}

function htmlText(html) {
    // Template contents are inert, including image and iframe URLs. Only text
    // nodes leave this fragment. Never attach the parsed markup to the page.
    const template = document.createElement('template')
    template.innerHTML = html
    const fragment = template.content
    fragment.querySelectorAll('script,style,title,iframe,object,svg,math,noscript,template,[hidden]').forEach(node => node.remove())
    fragment.querySelectorAll('br,p,div,li,tr,blockquote,pre,h1,h2,h3,h4,h5,h6').forEach(node => node.after('\n'))
    return fragment.textContent.replace(/\u00a0/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
}

const header = value => (value || '').split(/[\r\n\u2028\u2029]/, 1)[0].trim()

// Use a positive field list. In particular, local-content also returns
// private delivery headers and can contain attachment payloads.
export function exportEntry(message, content) {
    const name = header(message.from.name)
    const address = header(message.from.address)
    const plain = content?.plain_body?.trim()
    return {
        subject: header(message.subject),
        from: name && address ? `${name} <${address}>` : name || address,
        to: header(message.to),
        date: message.dateMs ? new Date(message.dateMs).toISOString() : header(message.date),
        text: plain || (content?.html_body ? htmlText(content.html_body) : ''),
        attachmentNames: (content?.attachments || []).filter(file => !file.is_inline)
            .map(file => header(file.filename)).filter(Boolean),
    }
}

export async function prepareThreadExport(accountId, thread, { mailbox, uid, uidValidity, signal }) {
    const anchors = thread.messages.filter(message => message.isAnchor)
    const [anchor] = anchors
    if (!accountId || anchors.length !== 1 || !anchor.mailbox || !anchor.uid
        || (mailbox && mailboxIdentity(mailbox) !== mailboxIdentity(anchor.mailbox))
        || (uid != null && String(uid) !== anchor.uid)
        || (uidValidity != null && uidValidity !== anchor.uidValidity)) {
        throw new Error('Invalid conversation anchor')
    }
    const candidates = thread.messages.filter(message => !message.isAnchor && message.matchedBy === 'references')
    const selection = [anchor, ...candidates.slice(0, MAX_MESSAGES - 1)]
    const headers = await mapLimited(selection, signal, message => verifiedHeader(accountId, message, signal))
    const chain = referenceChain(headers)
    const entries = await mapLimited(chain, signal, async message => {
        const query = mailQuery(message.mailbox, message.uidValidity)
        const path = `/api/offline/${encodeURIComponent(accountId)}/local-content/${encodeURIComponent(message.uid)}?${query}`
        const response = await apiFetch(path, { cache: 'no-store', signal })
        if (!response.ok && response.status !== 404) throw new Error('Local read failed')
        const content = response.ok ? await response.json() : null
        if (content && String(content.id) !== message.uid) throw new Error('Message changed')
        return exportEntry(message, content)
    })
    return {
        subject: header(anchor.subject) || '(No subject)',
        entries,
        missing: entries.filter(entry => !entry.text).length,
        truncated: thread.truncated || candidates.length >= MAX_MESSAGES,
    }
}

export function threadFilename(subject, format) {
    const clean = sanitizeDownloadFilename(header(subject).replace(/[/\\]/g, ' ') || 'conversation')
    const base = Array.from(clean.replace(/\s+/g, ' ')).slice(0, 60).join('').replace(/[ .]+$/, '')
    return `thread-${base || 'conversation'}.${format === 'html' ? 'html' : 'md'}`
}

const escapeHtml = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;')
const escapeMarkdown = text => text
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replace(/[\\`*_{}[\]()#+!|~=]/g, '\\$&')
    .replace(/^( {0,3})(-|\d+\.)/gm, (_, indent, marker) => indent + marker.slice(0, -1) + '\\' + marker.at(-1))
    .replaceAll('://', '&#58;//')

function renderEntry(entry, html) {
    const escape = html ? escapeHtml : escapeMarkdown
    const subject = escape(entry.subject || '(No subject)')
    const fields = [
        ['From', entry.from], ['To', entry.to], ['Date', entry.date],
        ['Attachments', entry.attachmentNames.join(', ')],
    ].filter(([, value]) => value)
    const body = escape(entry.text || '[Body unavailable]')
    if (html) {
        const lines = fields.map(([label, value]) => `<div><strong>${label}:</strong> ${escape(value)}</div>`)
        return `<article><header><h2 dir="auto">${subject}</h2>${lines.join('')}</header><p dir="auto">${body}</p></article>\n`
    }
    const lines = fields.map(([label, value]) => `**${label}:** ${escape(value)}`)
    return `## ${subject}\n\n${lines.join('  \n')}\n\n${body.replace(/\r?\n/g, '  \n')}\n\n`
}

export function buildThreadFile(model, format) {
    const html = format === 'html'
    const title = html ? escapeHtml(model.subject) : escapeMarkdown(model.subject)
    const start = html ? `<!doctype html>
<html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${title}</title><style>
body{font:11pt/1.5 system-ui,sans-serif;max-width:48rem;margin:auto;padding:2rem;overflow-wrap:anywhere}
article{border-top:1px solid;padding-block:1rem}header{break-inside:avoid;break-after:avoid}h2{font-size:1.15em;margin:0 0 .5rem}
p{white-space:pre-wrap} @media print{body{padding:0;max-width:none}}
</style></head><body><h1 dir="auto">${title}</h1>\n` : `# ${title}\n\n`
    const notice = html ? '<strong>Partial export</strong>\n' : '**Partial export**\n\n'
    const end = html ? '</body></html>' : ''
    let remaining = MAX_BYTES - encoder.encode(start + notice + end).length
    const parts = []
    for (const entry of model.entries) {
        // Escaping can only increase the byte length. Avoid constructing a
        // potentially very large escaped string when it already cannot fit.
        if (entry.text.length > remaining) break
        const part = renderEntry(entry, html)
        remaining -= encoder.encode(part).length
        if (remaining < 0) break
        parts.push(part)
    }
    if (!parts.length) return null
    const partial = Boolean(model.truncated || model.missing || parts.length < model.entries.length)
    return {
        text: start + (partial ? notice : '') + parts.join('') + end,
        filename: threadFilename(model.subject, format),
        mime: html ? 'text/html' : 'text/markdown',
        partial,
        count: parts.length,
    }
}
