/**
 * Lightweight event-based notification/toast bus and error-message helper.
 * Safe to import and use in both browser and Node test environments.
 */

export const MAX_NOTIFICATIONS = 5

export const DEFAULT_DURATIONS = Object.freeze({
  info: 4500,
  success: 4000,
  warning: 6000,
  error: 7000,
})

export const ERROR_CODE_MESSAGES = Object.freeze({
  NETWORK_ERROR: 'Could not reach the server. Check your connection and try again.',
  OFFLINE: 'You appear to be offline.',
  TIMEOUT: 'The request timed out. Please try again.',
  ABORTED: 'The request was cancelled.',
  BAD_REQUEST: 'The request could not be completed. Please check your input.',
  VALIDATION_ERROR: 'Please check the entered information and try again.',
  AUTH_REQUIRED: 'Authentication is required. Please sign in again.',
  UNAUTHORIZED: 'Authentication is required. Please sign in again.',
  FORBIDDEN: 'You do not have permission to perform this action.',
  NOT_FOUND: 'The requested item could not be found.',
  CONFLICT: 'This item was modified elsewhere. Please refresh and try again.',
  PAYLOAD_TOO_LARGE: 'The item or attachment is too large.',
  KEYRING_UNAVAILABLE: 'The system keyring is unavailable.',
  KEYRING_DENIED: 'Access to the system keyring was denied.',
  RATE_LIMITED: 'Too many requests. Please wait a moment and try again.',
  DATABASE_ERROR: 'A local database error occurred. Please try again.',
  SERVER_ERROR: 'An internal server error occurred. Please try again.',
  SERVICE_UNAVAILABLE: 'The service is temporarily unavailable. Please try again later.',
  SYNC_FAILED: 'Synchronization failed. Please try again.',
  SEND_FAILED: 'Could not send the message. Please try again.',
  STORAGE_FULL: 'Not enough storage space available.',
})

const HTTP_STATUS_TO_CODE = Object.freeze({
  400: 'BAD_REQUEST',
  401: 'AUTH_REQUIRED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  408: 'TIMEOUT',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  422: 'VALIDATION_ERROR',
  428: 'KEYRING_UNAVAILABLE',
  429: 'RATE_LIMITED',
  500: 'SERVER_ERROR',
  502: 'SERVICE_UNAVAILABLE',
  503: 'SERVICE_UNAVAILABLE',
  504: 'TIMEOUT',
})

const VALID_LEVELS = new Set(['info', 'success', 'warning', 'error'])

const listeners = new Set()
const timers = new Map()
let items = []
let snapshot = Object.freeze([])
let nextId = 0

function emit() {
  snapshot = Object.freeze([...items])
  listeners.forEach((listener) => {
    try {
      listener(snapshot)
    } catch {
      // Isolate subscriber errors so one broken listener cannot break the bus.
    }
  })
}

function clearTimer(id) {
  const timer = timers.get(id)
  if (timer !== undefined) {
    clearTimeout(timer)
    timers.delete(id)
  }
}

function normalizeLevel(level) {
  return VALID_LEVELS.has(level) ? level : 'info'
}

/**
 * Resolve a known error code, HTTP status, or Error-like object into a
 * user-facing message. Optionally accepts a translator function `t(msg)`.
 */
export function errorCodeToMessage(
  input,
  { fallback = 'Something went wrong. Please try again.', t } = {},
) {
  const translate = typeof t === 'function' ? t : (text) => text

  if (input == null || input === '') {
    return translate(fallback)
  }

  if (typeof input === 'number') {
    const code = HTTP_STATUS_TO_CODE[input]
    return translate(code ? ERROR_CODE_MESSAGES[code] : fallback)
  }

  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (!trimmed) return translate(fallback)
    const upper = trimmed.toUpperCase()
    if (Object.prototype.hasOwnProperty.call(ERROR_CODE_MESSAGES, upper)) {
      return translate(ERROR_CODE_MESSAGES[upper])
    }
    const asNumber = Number(trimmed)
    if (Number.isInteger(asNumber) && HTTP_STATUS_TO_CODE[asNumber]) {
      return translate(ERROR_CODE_MESSAGES[HTTP_STATUS_TO_CODE[asNumber]])
    }
    return translate(trimmed)
  }

  if (typeof input === 'object') {
    if (typeof input.code === 'string' && input.code.trim()) {
      const upper = input.code.trim().toUpperCase()
      if (Object.prototype.hasOwnProperty.call(ERROR_CODE_MESSAGES, upper)) {
        return translate(ERROR_CODE_MESSAGES[upper])
      }
    }

    if (typeof input.status === 'number' && HTTP_STATUS_TO_CODE[input.status]) {
      // Preserve explicit backend messages for 400-level errors when provided.
      if (input.status === 400 && typeof input.message === 'string' && input.message.trim()) {
        return translate(input.message.trim())
      }
      return translate(ERROR_CODE_MESSAGES[HTTP_STATUS_TO_CODE[input.status]])
    }

    if (input.name === 'AbortError') {
      return translate(ERROR_CODE_MESSAGES.ABORTED)
    }

    if (
      input.name === 'TypeError'
      && typeof input.message === 'string'
      && /failed to fetch|networkerror|load failed/i.test(input.message)
    ) {
      return translate(ERROR_CODE_MESSAGES.NETWORK_ERROR)
    }

    if (typeof input.message === 'string' && input.message.trim()) {
      const trimmed = input.message.trim()
      const upper = trimmed.toUpperCase()
      if (Object.prototype.hasOwnProperty.call(ERROR_CODE_MESSAGES, upper)) {
        return translate(ERROR_CODE_MESSAGES[upper])
      }
      return translate(trimmed)
    }

    if (typeof input.error === 'string' && input.error.trim()) {
      return errorCodeToMessage(input.error, { fallback, t })
    }
  }

  return translate(fallback)
}

export const formatErrorMessage = errorCodeToMessage

/**
 * Push a notification onto the bus.
 * Returns the notification id, or `null` if the message is empty.
 */
export function notify(level, message, options = {}) {
  const normalizedLevel = normalizeLevel(level)
  const text = typeof message === 'string'
    ? message.trim()
    : (message instanceof Error ? errorCodeToMessage(message) : String(message ?? '').trim())

  if (!text) return null

  const id = ++nextId
  const duration = options.duration !== undefined
    ? options.duration
    : DEFAULT_DURATIONS[normalizedLevel]

  const entry = Object.freeze({
    id,
    level: normalizedLevel,
    message: text,
    title: typeof options.title === 'string' && options.title.trim() ? options.title.trim() : null,
    createdAt: Date.now(),
  })

  items = [...items, entry]
  while (items.length > MAX_NOTIFICATIONS) {
    const dropped = items.shift()
    if (dropped) clearTimer(dropped.id)
  }

  if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) {
    const timer = setTimeout(() => {
      dismissNotification(id)
    }, duration)
    if (typeof timer?.unref === 'function') timer.unref()
    timers.set(id, timer)
  }

  emit()
  return id
}

export function notifyInfo(message, options) {
  return notify('info', message, options)
}

export function notifySuccess(message, options) {
  return notify('success', message, options)
}

export function notifyWarning(message, options) {
  return notify('warning', message, options)
}

export function notifyError(messageOrError, options) {
  const text = typeof messageOrError === 'string'
    ? messageOrError
    : errorCodeToMessage(messageOrError, options)
  return notify('error', text, options)
}

notify.info = notifyInfo
notify.success = notifySuccess
notify.warning = notifyWarning
notify.error = notifyError
notify.dismiss = dismissNotification
notify.clear = clearNotifications

export function dismissNotification(id) {
  clearTimer(id)
  const next = items.filter((item) => item.id !== id)
  if (next.length === items.length) return false
  items = next
  emit()
  return true
}

export function clearNotifications() {
  for (const id of Array.from(timers.keys())) {
    clearTimer(id)
  }
  if (items.length === 0) return
  items = []
  emit()
}

export function getNotifications() {
  return snapshot
}

export function subscribeNotifications(listener) {
  if (typeof listener !== 'function') return () => {}
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export default notify
