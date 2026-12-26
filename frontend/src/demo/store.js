// Mutable in-memory state behind the mock API.
//
// Every mutation the UI performs (read/unread, move, delete, send, contacts,
// tasks, events, settings) lands here, so the demo behaves like a real client
// for as long as the tab is open. A reload restores the pristine dataset — that
// is deliberate: the try-it page should always open in a known-good state.

import {
  ACCOUNT,
  CALENDARS,
  CONTACTS,
  CONTACT_LISTS,
  DEMO_ACCOUNT_ID,
  EVENTS,
  MAILBOXES,
  MAILBOX_ROLES,
  MAILS,
  TASKS,
  TASK_LISTS,
} from './data.js'

const clone = (value) => JSON.parse(JSON.stringify(value))

function createStore() {
  let nextId = 1
  const id = () => nextId++

  return {
    accountId: DEMO_ACCOUNT_ID,
    account: clone(ACCOUNT),

    mailboxes: [...MAILBOXES],
    roles: { ...MAILBOX_ROLES },

    // { mailbox, preview, content } — the mailbox field is what moves.
    mails: clone(MAILS).map((mail) => ({
      ...mail,
      preview: { ...mail.preview, uid_validity: 1 },
      content: { ...mail.content, uid_validity: 1 },
    })),
    scheduled: [],
    rules: [],
    unsubscribedFolders: [],
    attachmentData: new Map(),

    contacts: CONTACTS.map((card) => ({
      id: id(),
      card: clone(card),
      createdAt: null,
      updatedAt: null,
    })),
    contactLists: CONTACT_LISTS.map((name) => ({ list_id: id(), name })),

    tasks: TASKS.map((card) => ({
      id: id(),
      card: { ...clone(card), uid: `task-${id()}` },
      createdAt: null,
      updatedAt: null,
    })),
    taskLists: TASK_LISTS.map((l, i) => ({ listId: i + 1, ...clone(l), count: 0 })),

    events: EVENTS.map((card) => ({
      id: id(),
      card: { ...clone(card), uid: `event-${id()}` },
      createdAt: null,
      updatedAt: null,
    })),
    calendars: CALENDARS.map((c, i) => ({ calendarId: i + 1, ...clone(c) })),

    blockedSenders: [],
    offlineConfig: {
      enabled: true,
      // Same shape the backend returns: mode is all | by_days | by_count.
      initial_sync_policy: { mode: 'by_days', value: 30 },
      download_rules: [],
      cache_raw_rfc822: true,
    },
    securitySettings: { data_encrypted: true },
    calendarBackend: 'local',
    tasksBackend: 'local',
    contactsBackend: 'local',

    // Queued offline actions are counted but never actually flushed anywhere.
    queueDepth: 0,
    lastSyncAt: new Date().toISOString(),

    nextId: id,
  }
}

export const store = createStore()

export const newId = () => store.nextId()
