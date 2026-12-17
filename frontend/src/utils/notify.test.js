import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAX_NOTIFICATIONS,
  clearNotifications,
  dismissNotification,
  errorCodeToMessage,
  formatErrorMessage,
  getNotifications,
  notify,
  notifyError,
  notifyInfo,
  notifySuccess,
  notifyWarning,
  subscribeNotifications,
} from './notify.js'

test('notify publishes typed notifications and notifies subscribers', (t) => {
  clearNotifications()
  t.after(clearNotifications)

  const received = []
  t.after(subscribeNotifications((list) => received.push(list)))

  const id1 = notify.info('Sync started', { duration: 0 })
  const id2 = notify.success('Saved', { duration: 0, title: 'Settings' })
  const id3 = notify.warning('Slow connection', { duration: 0 })
  const id4 = notify.error('Failed to connect', { duration: 0 })

  assert.ok(id1 && id2 && id3 && id4)
  const list = getNotifications()
  assert.equal(list.length, 4)
  assert.deepEqual(
    list.map((item) => [item.level, item.message, item.title]),
    [
      ['info', 'Sync started', null],
      ['success', 'Saved', 'Settings'],
      ['warning', 'Slow connection', null],
      ['error', 'Failed to connect', null],
    ],
  )
  assert.equal(received.length, 4)
  // Snapshot identity is stable between reads when nothing changes.
  assert.equal(getNotifications(), list)
})

test('named helpers mirror notify.<level> and ignore empty messages', (t) => {
  clearNotifications()
  t.after(clearNotifications)

  assert.equal(notifyInfo('   ', { duration: 0 }), null)
  assert.equal(notify('info', '', { duration: 0 }), null)
  assert.equal(getNotifications().length, 0)

  notifyInfo('Info', { duration: 0 })
  notifySuccess('Success', { duration: 0 })
  notifyWarning('Warning', { duration: 0 })
  notifyError({ code: 'OFFLINE' }, { duration: 0 })

  const list = getNotifications()
  assert.equal(list.length, 4)
  assert.equal(list[3].level, 'error')
  assert.equal(list[3].message, 'You appear to be offline.')
})

test('dismissNotification and clearNotifications remove notifications cleanly', (t) => {
  clearNotifications()
  t.after(clearNotifications)

  const id1 = notify.info('First', { duration: 0 })
  const id2 = notify.info('Second', { duration: 0 })

  assert.equal(dismissNotification(999999), false)
  assert.equal(dismissNotification(id1), true)
  assert.deepEqual(getNotifications().map((n) => n.id), [id2])

  clearNotifications()
  assert.equal(getNotifications().length, 0)
})

test('notifications auto-dismiss after duration and respect MAX_NOTIFICATIONS cap', async (t) => {
  clearNotifications()
  t.after(clearNotifications)

  for (let i = 0; i < MAX_NOTIFICATIONS + 2; i += 1) {
    notify.info(`Item ${i}`, { duration: 0 })
  }
  const capped = getNotifications()
  assert.equal(capped.length, MAX_NOTIFICATIONS)
  assert.equal(capped[0].message, 'Item 2')

  clearNotifications()
  notify.success('Ephemeral', { duration: 25 })
  assert.equal(getNotifications().length, 1)
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(getNotifications().length, 0)
})

test('errorCodeToMessage maps codes, HTTP statuses, and Error instances', () => {
  assert.equal(formatErrorMessage, errorCodeToMessage)
  assert.equal(
    errorCodeToMessage('NETWORK_ERROR'),
    'Could not reach the server. Check your connection and try again.',
  )
  assert.equal(
    errorCodeToMessage('keyring_denied'),
    'Access to the system keyring was denied.',
  )
  assert.equal(
    errorCodeToMessage(401),
    'Authentication is required. Please sign in again.',
  )
  assert.equal(
    errorCodeToMessage(503),
    'The service is temporarily unavailable. Please try again later.',
  )
  assert.equal(
    errorCodeToMessage({ status: 400, message: "You can't delete your only list." }),
    "You can't delete your only list.",
  )
  assert.equal(
    errorCodeToMessage({ status: 403, message: 'Forbidden' }),
    'You do not have permission to perform this action.',
  )

  const abortErr = new Error('The user aborted a request.')
  abortErr.name = 'AbortError'
  assert.equal(errorCodeToMessage(abortErr), 'The request was cancelled.')

  const fetchErr = new TypeError('Failed to fetch')
  assert.equal(
    errorCodeToMessage(fetchErr),
    'Could not reach the server. Check your connection and try again.',
  )

  assert.equal(
    errorCodeToMessage(null, { fallback: 'Custom fallback' }),
    'Custom fallback',
  )

  const translated = errorCodeToMessage('OFFLINE', { t: (key) => `[tr] ${key}` })
  assert.equal(translated, '[tr] You appear to be offline.')
})
