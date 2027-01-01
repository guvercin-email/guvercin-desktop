// Accept either a card or a fetchContacts record. Keep record identity and
// bookkeeping separate from the card fields that can be merged.
export function contactCard(contact) {
  return contact?.card ?? contact ?? {}
}

const text = (value) => String(value ?? '').trim()
const lower = (value) => text(value).toLowerCase()
const digits = (value) => text(value).replace(/\D/g, '')
const entries = (value) => Array.isArray(value) ? value : []
const valueOf = (entry) => typeof entry === 'object' ? entry?.value : entry

export function contactFullName(card) {
  const name = card.name
  const parts = [name?.first, name?.middle, name?.last].map(text).filter(Boolean)
  if (text(name?.first) && text(name?.last)) return parts.join(' ')
  return text(card.displayName) || text(card.fullName)
    || (typeof name === 'string' ? name.trim() : parts.join(' '))
}

function foldedName(card) {
  // A given name or a surname alone is too ambiguous to link two records.
  const name = card.name
  if (typeof name === 'object' && !(text(name?.first) && text(name?.last))
    && !text(card.displayName) && !text(card.fullName)) return ''

  // Canonicalize decomposed dotted I too, without stripping marks from
  // unrelated scripts. A company, email or phone fallback isn't a name.
  return contactFullName(card).normalize('NFC').toLowerCase()
    .replace(/i\u0307|ı/g, 'i').replace(/ç/g, 'c').replace(/ğ/g, 'g')
    .replace(/ö/g, 'o').replace(/ş/g, 's').replace(/ü/g, 'u')
    .replace(/\s+/g, ' ')
}

const reasonOrder = ['email', 'phone', 'name']

/**
 * Return disjoint { contacts, reasons } groups in input order. Index every
 * value once and union its owners so bridging matches need no pairwise scan.
 */
export function detectDuplicateGroups(contacts = []) {
  const records = entries(contacts).filter(Boolean)
  const parent = records.map((_, i) => i)
  const owners = new Map()
  const matches = []

  function root(i) {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]]
      i = parent[i]
    }
    return i
  }

  function index(i, reason, value) {
    if (!value) return
    const key = reason + ':' + value
    const first = owners.get(key)
    if (first === undefined) owners.set(key, i)
    else if (first !== i) {
      parent[root(i)] = root(first)
      matches[i] ??= new Set()
      matches[i].add(reason)
    }
  }

  records.forEach((record, i) => {
    const card = contactCard(record)
    for (const email of entries(card.emails)) index(i, 'email', lower(valueOf(email)))
    for (const phone of entries(card.phones)) index(i, 'phone', digits(valueOf(phone)))
    index(i, 'name', foldedName(card))
  })

  const groups = new Map()
  records.forEach((record, i) => {
    const id = root(i)
    if (!groups.has(id)) groups.set(id, { contacts: [], reasons: new Set() })
    const group = groups.get(id)
    group.contacts.push(record)
    for (const reason of matches[i] ?? []) group.reasons.add(reason)
  })
  return [...groups.values()]
    .filter((group) => group.contacts.length > 1)
    .map(({ contacts, reasons }) => ({ contacts, reasons: reasonOrder.filter((r) => reasons.has(r)) }))
}

function addressKey(address) {
  if (!address || typeof address !== 'object') return lower(address)
  // Labels describe usage, not location. Compare the actual fields in a
  // stable order, keeping e.g. distinct postal codes and PO boxes separate.
  const parts = Object.keys(address).sort()
    .filter((key) => key !== 'label' && text(address[key]))
    .map((key) => [key, lower(address[key]).replace(/\s+/g, ' ')])
  return parts.length ? JSON.stringify(parts) : ''
}

const listKey = (entry) => lower(entry?.list_id ?? entry?.id ?? entry?.name ?? entry)

const collectionKeys = {
  emails: (entry) => lower(valueOf(entry)),
  phones: (entry) => digits(valueOf(entry)) || text(valueOf(entry)),
  addresses: addressKey,
  websites: (entry) => text(valueOf(entry)),
  im: (entry) => text(valueOf(entry)),
  categories: lower,
  tags: listKey,
  lists: listKey,
}

function unique(values, key) {
  const seen = new Set()
  return values.filter((value) => {
    const id = key(value)
    if (!id || seen.has(id)) return false
    seen.add(id)
    return true
  })
}

function mergeNotes(notes) {
  // Re-merging a card may bring back paragraphs already in the primary.
  // Preserve repeated lines within one note, including intentional repeats.
  const seen = new Set()
  const result = []
  for (const note of notes) {
    const paragraphs = text(note).replace(/\r\n?/g, '\n').split(/\n[ \t]*\n+/).map(text)
    for (const paragraph of paragraphs) {
      if (paragraph && !seen.has(paragraph)) result.push(paragraph)
    }
    for (const paragraph of paragraphs) seen.add(paragraph)
  }
  return result.join('\n\n')
}

function fillBlanks(target, source) {
  const result = { ...target }
  for (const [key, value] of Object.entries(source)) {
    if (!text(result[key])) result[key] = value
  }
  return result
}

/**
 * Keep the primary's shape, IDs and populated scalar fields. For repeated
 * values the first occurrence wins, including its label and formatting.
 * The returned card can be edited without mutating any source card.
 */
export function mergeContactsLosslessly(primary, duplicates = []) {
  const cards = [contactCard(primary), ...entries(duplicates).map(contactCard)]
  const merged = { ...cards[0] }

  for (const [field, key] of Object.entries(collectionKeys)) {
    if (cards.some((card) => Array.isArray(card[field]))) {
      merged[field] = unique(cards.flatMap((card) => entries(card[field])), key)
    }
  }

  // Treat the name as a unit. Don't invent a new identity from parts of
  // different names just because two people share a phone number.
  for (const card of cards.slice(1)) {
    if (!contactFullName(merged) && contactFullName(card)) {
      if (card.displayName) merged.displayName = card.displayName
      if (card.fullName) merged.fullName = card.fullName
      if (card.name) {
        merged.name = typeof card.name === 'string' ? card.name : fillBlanks(merged.name, card.name)
      }
    }
    for (const field of ['organization', 'personal']) {
      if (card[field]) merged[field] = fillBlanks(merged[field], card[field])
    }
    if (!text(merged.photo) && text(card.photo)) merged.photo = card.photo
  }

  if (cards.some((card) => card.personal?.notes != null)) {
    merged.personal.notes = mergeNotes(cards.map((card) => card.personal?.notes))
  }
  if (cards.some((card) => card.notes != null)) {
    merged.notes = mergeNotes(cards.map((card) => card.notes))
  }
  const starred = cards.some((card) => card.isFavorite || card.favorite)
  if (cards.some((card) => 'isFavorite' in card)) merged.isFavorite = starred
  if (cards.some((card) => 'favorite' in card)) merged.favorite = starred

  return structuredClone(primary?.card ? { ...primary, card: merged } : merged)
}
