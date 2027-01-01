import { escapeHtml } from './composeHtml.js'

// Plain text only. The same grammar is used for discovery and substitution.
const TOKEN = /(?<!\{)\{\{[ \t]*([\p{L}_][\p{L}\p{M}\d_-]*)[ \t]*\}\}(?!\})/gu

// Saved compose templates use plainBody and identity snippets use plain.
function plainBody(template) {
    return template.body ?? template.plainBody ?? template.plain ?? ''
}

export function extractTemplateVariables(template = {}) {
    const keys = new Set()
    for (const text of [template.subject, plainBody(template)]) {
        for (const match of String(text ?? '').matchAll(TOKEN)) keys.add(match[1])
    }
    return [...keys]
}

function mailbox(value) {
    if (typeof value !== 'string') return value ?? {}
    const match = value.trim().match(/^([^<>]*)<([^<>]+)>$/)
    return match
        ? { name: match[1].trim().replace(/^"|"$/g, ''), email: match[2].trim() }
        : { email: value.trim() }
}

function builtins(context, keys) {
    const recipient = mailbox(context.recipient ?? context.toRecipients?.[0])
    const sender = mailbox(context.sender ?? context.identity ?? context.from)
    const name = recipient.name?.split(',').at(-1).trim() || ''
    return {
        recipient_first_name: recipient.firstName || name.split(/\s+/)[0],
        recipient_email: recipient.email,
        sender_name: sender.name || sender.display_name,
        sender_email: sender.email || sender.address,
        today: keys.includes('today') ? (context.now ?? new Date()).toLocaleDateString(context.locale) : '',
    }
}

function fieldValue(values, key) {
    return Object.hasOwn(values, key) ? String(values[key] ?? '') : ''
}

/**
 * Pass draft.toRecipients/from directly or provide the first contact as
 * recipient { firstName, name, email } and sender { name, email } or identity.
 * Only requested built-ins are exposed. An explicit edit can clear a default.
 */
export function resolveTemplateVariables(template, context = {}, edits = {}) {
    const variables = extractTemplateVariables(template)
    const fields = { ...builtins(context, variables), ...edits }
    const values = Object.fromEntries(variables.map((key) => [key, fieldValue(fields, key)]))
    return { variables, values, missing: variables.filter((key) => !values[key].trim()) }
}

/**
 * Substitute once, keeping unresolved tokens visible. HTML mode escapes the
 * entire result (including the template itself) for use as HTML text content.
 */
export function renderTemplate(template, values = {}, { html = false } = {}) {
    function render(text) {
        const result = String(text ?? '').replace(TOKEN, (token, key) => {
            const value = fieldValue(values, key)
            return value.trim() ? value : token
        })
        return html ? escapeHtml(result) : result
    }
    return { subject: render(template.subject).replace(/[\r\n]+/g, ' '), body: render(plainBody(template)) }
}

export const STARTER_TEMPLATES = [
    {
        id: 'follow-up',
        name: 'Follow-up',
        subject: 'Following up on {{topic}}',
        body: 'Hi {{recipient_first_name}},\n\nHave you had a chance to review {{topic}}? I’m happy to answer any questions.\n\nBest,\n{{sender_name}}',
    },
    {
        id: 'meeting-request',
        name: 'Meeting request',
        subject: 'Time to discuss {{topic}}',
        body: 'Hi {{recipient_first_name}},\n\nWould {{proposed_time}} work for a meeting about {{topic}}? If another time suits you better, please let me know.\n\nBest,\n{{sender_name}}',
    },
    {
        id: 'introduction',
        name: 'Introduction',
        subject: 'Introducing {{sender_name}} from {{company}}',
        body: 'Hi {{recipient_first_name}},\n\nI’m {{sender_name}} from {{company}}. I’d love to hear about your work on {{topic}}. Would you be open to a short call?\n\nBest,\n{{sender_name}}',
    },
    {
        id: 'out-of-office',
        name: 'Out of office',
        subject: 'Out of office until {{return_date}}',
        body: 'Thanks for your message. I’m away and will reply when I return on {{return_date}}. For urgent requests, please contact {{backup_contact}}.\n\nBest,\n{{sender_name}}',
    },
    {
        id: 'invoice-sent',
        name: 'Invoice sent',
        subject: 'Invoice {{invoice_number}} for {{project}}',
        body: 'Hi {{recipient_first_name}},\n\nI’ve sent invoice {{invoice_number}} for {{project}}. Payment is due on {{due_date}}. Please let me know if you need another copy.\n\nThank you,\n{{sender_name}}',
    },
    {
        id: 'thank-you',
        name: 'Thank you',
        subject: 'Thank you for {{occasion}}',
        body: 'Hi {{recipient_first_name}},\n\nThank you for {{occasion}}. I really appreciate your time and support.\n\nWarmly,\n{{sender_name}}',
    },
]
