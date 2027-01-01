import { foldSearchText } from './searchText.js'

const text = (value) => typeof value === 'string' ? value.trim() : ''
const list = (value) => Array.isArray(value) ? value : []

// Explicit field lists keep private contact notes, raw messages, saved query
// bodies and unrelated record metadata out of both matching and previews.
function mailFields(mail) {
    return [
        mail.subject, mail.name, mail.address, mail.from?.name, mail.from?.address,
        mail.from, mail.sender, mail.preview_snippet || mail.snippet,
    ]
}

function eventFields(event) {
    return [
        event.title, event.location, event.start,
        ...list(event.attendees).flatMap((person) => [person?.name, person?.email, person]),
        event.description,
    ]
}

function contactFields(contact) {
    const { name, organization } = contact
    const fullName = [name?.first, name?.middle, name?.last].map(text).filter(Boolean).join(' ')
    return [
        contact.displayName, name, fullName, name?.fileAs, contact.email,
        ...list(contact.emails).map((email) => email?.value ?? email),
        organization?.company, contact.company, name?.nickname,
    ]
}

function taskFields(task) {
    return [task.title, task.due, task.description, task.notes]
}

function actionFields(action) {
    const title = text(action.label) || text(action.name) || text(action.title)
    return title ? [title, action.category, action.description] : []
}

/**
 * Index one account's local snapshots. Untagged records belong to the supplied
 * account. Rebuild on replacement of a snapshot, not on each keystroke.
 * Organizer records may be raw cards or { id, card } envelopes.
 */
export function buildPaletteIndex({ accountId, mail, events, contacts, tasks, smartViews, commands } = {}) {
    function index(kind, records, fields) {
        const rows = []
        for (const source of list(records)) {
            if (!source || typeof source !== 'object') continue
            const owner = source.accountId ?? source.account_id
            if (accountId != null && owner != null && String(owner) !== String(accountId)) continue

            const card = source.card ?? source
            const values = fields(card).map(text).filter(Boolean)
            if (!values.length) continue
            const [title, ...details] = values
            if (fields === actionFields) values.push(...list(card.keywords).map(text).filter(Boolean))
            rows.push({
                kind, key: source.id ?? source.key ?? card.uid ?? null, source, title,
                snippet: details.find((detail) => detail !== title) || '',
                fields: values.map(foldSearchText),
            })
        }
        return rows
    }
    return {
        mail: index('mail', mail, mailFields),
        calendar: index('calendar', events, eventFields),
        contacts: index('contacts', contacts, contactFields),
        tasks: index('tasks', tasks, taskFields),
        smartViews: index('smartViews', smartViews, actionFields),
        commands: index('commands', commands, actionFields),
    }
}

// Exact title > prefix > word start > substring > ordered subsequence.
// Check every occurrence: the first hit can be inside a word.
function matchField(field, token) {
    if (field.startsWith(token)) return 4
    let at = field.indexOf(token)
    if (at !== -1) {
        while (at !== -1) {
            if (!/[\p{L}\p{N}\p{M}]/u.test(field[at - 1])) return 3
            at = field.indexOf(token, at + 1)
        }
        return 2
    }
    if (token.length < 2 || field.length <= token.length) return 0
    let cursor = 0
    for (const char of token) {
        const next = field.indexOf(char, cursor)
        if (next === -1) return 0
        cursor = next + char.length
    }
    return 1
}

function scoreFields(fields, phrase, tokens) {
    if (fields[0] === phrase) return 50
    if (fields[0].startsWith(phrase)) return 45

    // All tokens must match. The weakest token sets the tier, with a
    // tie-break for matching the title rather than just secondary fields.
    let tier = 4
    let titleMatch = true
    for (const token of tokens) {
        let best = matchField(fields[0], token)
        if (!best) titleMatch = false
        for (let i = 1; i < fields.length && best < 4; i++) {
            best = Math.max(best, matchField(fields[i], token))
        }
        if (!best) return 0
        tier = Math.min(tier, best)
    }
    return tier * 10 + (titleMatch ? 1 : 0)
}

function result({ kind, key, source, title, snippet }, score) {
    return { kind, key, source, title, snippet, score }
}

function suggestions(commands, recentIds, limit) {
    const recent = []
    for (const id of new Set(recentIds)) {
        const row = commands.find((command) => command.key === id)
        if (row) recent.push(row)
        if (recent.length === limit) break
    }
    const available = commands.filter((row) => !recent.includes(row))
    const jumps = available.filter(({ source, key }) => source.quickJump || String(key).startsWith('section-'))
    return [
        { id: 'recent', items: recent.map((row) => result(row, 0)) },
        { id: 'quickJumps', items: (jumps.length ? jumps : available).slice(0, limit).map((row) => result(row, 0)) },
    ].filter(({ items }) => items.length)
}

/**
 * Return nonempty sections ordered by their best match. Equal scores retain
 * the caller's order, so e.g. a newest-first mailbox stays newest first.
 */
export function searchCommandPalette(index, query, { recentIds = [], limit = 3 } = {}) {
    const cap = Number.isInteger(limit) && limit >= 0 ? limit : 3
    if (!cap) return []
    const input = text(query)
    if (!input) return suggestions(index.commands, recentIds, cap)

    const commandsOnly = input.startsWith('>')
    const phrase = foldSearchText(commandsOnly ? input.slice(1) : input).trim().replace(/\s+/g, ' ')
    const tokens = phrase.split(' ')
    const sections = []
    const groups = commandsOnly ? { commands: index.commands } : index
    for (const [id, rows] of Object.entries(groups)) {
        const items = []
        for (const row of rows) {
            const score = phrase ? scoreFields(row.fields, phrase, tokens) : 1
            if (!score || (items.length === cap && score <= items.at(-1).score)) continue
            // Keep only the top few rows even for a very broad mailbox query.
            const pos = items.findIndex((item) => item.score < score)
            items.splice(pos < 0 ? items.length : pos, 0, result(row, score))
            if (items.length > cap) items.pop()
        }
        if (items.length) sections.push({ id, items })
    }
    return sections.sort((a, b) => b.items[0].score - a.items[0].score)
}
