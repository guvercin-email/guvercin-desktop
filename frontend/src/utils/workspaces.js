import { copyableSenderAddress, hasInvisibleOrControl } from './senderCopy.js'

export const WORKSPACE_STORAGE_KEY = 'guvercin_workspaces_v1'
export const WORK_HOURS = Object.freeze({ start: '09:00', end: '18:00' })
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/
const MAX_SENDERS = 1000
const MAX_CATEGORIES = 100

function group(id, name) {
  return { id, name, accountIds: [], schedule: null, showUntil: 0 }
}

function emptyGatekeeper() {
  return { until: 0, bySender: {}, byCategory: {} }
}

// All is implicit so new and unassigned accounts appear immediately.
export function createWorkspaceState() {
  return {
    activeId: 'all',
    groups: [group('work', 'Work'), group('personal', 'Personal')],
    gatekeeper: emptyGatekeeper(),
  }
}

function label(value, limit) {
  return typeof value === 'string' && value.length > 0 && value.length <= limit
    && value === value.trim() && !hasInvisibleOrControl(value)
}

export function workspaceAccountId(account) {
  const id = typeof account === 'object'
    ? account?.account_id ?? account?.accountId ?? account?.id
    : account
  if (Number.isSafeInteger(id) && id >= 0) return String(id)
  return label(id, 128) ? id : null
}

function validTimestamp(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15
}

function validSchedule(schedule) {
  return schedule === null || (hasShape(schedule, ['start', 'end'])
    && typeof schedule.start === 'string' && TIME.test(schedule.start)
    && typeof schedule.end === 'string' && TIME.test(schedule.end)
    && schedule.start !== schedule.end)
}

export function addWorkspace(state, id, name) {
  if (!label(id, 64) || !label(name, 64) || id === 'all'
    || state.groups.some((item) => item.id === id)) return state
  return { ...state, groups: [...state.groups, group(id, name)] }
}

export function selectWorkspace(state, id) {
  if (id !== 'all' && !state.groups.some((item) => item.id === id)) return state
  return { ...state, activeId: id }
}

function updateGroup(state, id, update) {
  const current = state.groups.find((item) => item.id === id)
  if (!current) return state
  const next = update(current)
  return { ...state, groups: state.groups.map((item) => item === current ? next : item) }
}

export function setWorkspaceMembership(state, id, account, checked) {
  const key = workspaceAccountId(account)
  if (!key || typeof checked !== 'boolean') return state
  return updateGroup(state, id, (item) => {
    const members = new Set(item.accountIds)
    if (checked) members.add(key)
    else members.delete(key)
    return { ...item, accountIds: [...members] }
  })
}

// Schedules describe visible hours on weekdays, in the current local time zone.
export function setWorkspaceSchedule(state, id, schedule) {
  if (!validSchedule(schedule)) return state
  return updateGroup(state, id, (item) => ({
    ...item, schedule: schedule && { ...schedule }, showUntil: 0,
  }))
}

export function showWorkspaceForHour(state, id, now = Date.now()) {
  return updateGroup(state, id, (item) => item.schedule
    ? { ...item, showUntil: Number(now) + 3600000 }
    : item)
}

export function isWorkspaceHidden(item, now = Date.now()) {
  if (!item.schedule || item.showUntil > now) return false
  const date = new Date(now)
  const { start, end } = item.schedule
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  let day = date.getDay()
  if (start < end) return day === 0 || day === 6 || time < start || time >= end
  // The portion after midnight belongs to the weekday on which the shift began.
  if (time < end) day = (day + 6) % 7
  return day === 0 || day === 6 || (time >= end && time < start)
}

// Filter before pagination, badge aggregation and notification delivery. A quiet
// membership wins even in All or when the account also belongs to another group.
export function visibleWorkspaceAccounts(state, accounts, now = Date.now()) {
  const active = state.groups.find((item) => item.id === state.activeId)
  const selected = state.activeId === 'all' ? null : new Set(active?.accountIds)
  const hidden = new Set(state.groups.flatMap((item) => isWorkspaceHidden(item, now) ? item.accountIds : []))
  return accounts.filter((account) => {
    const id = workspaceAccountId(account)
    return id && !hidden.has(id) && (!selected || selected.has(id))
  })
}

export function isGatekeeperActive(state, now = Date.now()) {
  return state.gatekeeper.until > now
}

export function startGatekeeper(state, until, now = Date.now()) {
  if (!validTimestamp(until) || until <= now) return state
  const gatekeeper = isGatekeeperActive(state, now) ? state.gatekeeper : emptyGatekeeper()
  return { ...state, gatekeeper: { ...gatekeeper, until } }
}

export function endGatekeeper(state) {
  return { ...state, gatekeeper: { ...state.gatekeeper, until: 0 } }
}

export function dismissReturnDigest(state, now = Date.now()) {
  return isGatekeeperActive(state, now) ? state : { ...state, gatekeeper: emptyGatekeeper() }
}

function senderAddress(value) {
  if (typeof value !== 'string' || hasInvisibleOrControl(value)) return ''
  const address = value.trim().match(/^(?:"[^"<>]*"\s*|[^<>,;@"]*)<([^<>]+)>$/)?.[1] ?? value
  return copyableSenderAddress(address.toLowerCase()) ?? ''
}

// Bound storage even for high-volume accounts. The empty key collects unknown
// and overflow entries. Computed properties also handle names like "__proto__".
function increment(counts, key, limit) {
  const known = Object.hasOwn(counts, key)
  if (!known && Object.keys(counts).length >= limit) key = ''
  return { ...counts, [key]: (Object.hasOwn(counts, key) ? counts[key] : 0) + 1 }
}

// Call once per distinct arrival, with that account's notificationSettings.vipSenders.
// A bypass still has to pass the ordinary notification rules. Never store mail content.
export function gateNotification(state, mail, vipSenders = [], now = Date.now()) {
  if (!isGatekeeperActive(state, now)) return { hold: false, state }
  const sender = senderAddress(mail?.address || mail?.from || mail?.sender)
  if (sender && Array.isArray(vipSenders) && vipSenders.some((vip) => senderAddress(vip) === sender)) {
    return { hold: false, state }
  }
  const category = label(mail?.category, 64) ? mail.category : ''
  const gatekeeper = {
    until: state.gatekeeper.until,
    bySender: increment(state.gatekeeper.bySender, sender, MAX_SENDERS),
    byCategory: increment(state.gatekeeper.byCategory, category, MAX_CATEGORIES),
  }
  return { hold: true, state: { ...state, gatekeeper } }
}

function total(counts) {
  return Object.values(counts).reduce((sum, count) => sum + count, 0)
}

export function returnDigest(state, now = Date.now()) {
  if (isGatekeeperActive(state, now)) return null
  const { bySender, byCategory } = state.gatekeeper
  const count = total(bySender)
  return count ? { total: count, bySender: { ...bySender }, byCategory: { ...byCategory } } : null
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype
}

function hasShape(value, keys) {
  return record(value) && Object.keys(value).length === keys.length
    && keys.every((key) => Object.hasOwn(value, key))
}

function validCounts(counts, limit, validKey) {
  return record(counts) && Object.keys(counts).length <= limit + Number(Object.hasOwn(counts, ''))
    && Object.entries(counts).every(([key, value]) =>
      (!key || validKey(key)) && Number.isSafeInteger(value) && value > 0)
    && Number.isSafeInteger(total(counts))
}

function validState(state) {
  if (!hasShape(state, ['activeId', 'groups', 'gatekeeper']) || !Array.isArray(state.groups)) return false
  const ids = new Set(['all'])
  for (const item of state.groups) {
    if (!hasShape(item, ['id', 'name', 'accountIds', 'schedule', 'showUntil'])
      || !label(item.id, 64) || ids.has(item.id) || !label(item.name, 64)
      || !Array.isArray(item.accountIds) || new Set(item.accountIds).size !== item.accountIds.length
      || ![...item.accountIds].every((id) => label(id, 128))
      || !validSchedule(item.schedule) || !validTimestamp(item.showUntil)
      || (!item.schedule && item.showUntil !== 0)) return false
    ids.add(item.id)
  }
  const gate = state.gatekeeper
  return ids.has(state.activeId) && ids.has('work') && ids.has('personal')
    && hasShape(gate, ['until', 'bySender', 'byCategory']) && validTimestamp(gate.until)
    && validCounts(gate.bySender, MAX_SENDERS, (key) => senderAddress(key) === key)
    && validCounts(gate.byCategory, MAX_CATEGORIES, (key) => label(key, 64))
    && total(gate.bySender) === total(gate.byCategory)
}

export function readWorkspaceState(storage) {
  try {
    const state = JSON.parse((storage ?? globalThis.localStorage).getItem(WORKSPACE_STORAGE_KEY))
    if (validState(state)) return state
  } catch {
    // Corrupt JSON or restricted web storage. Leave the original data untouched.
  }
  return createWorkspaceState()
}

export function saveWorkspaceState(state, storage) {
  try {
    if (!validState(state)) return false
    const store = storage ?? globalThis.localStorage
    store.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(state))
    return true
  } catch {
    return false
  }
}
