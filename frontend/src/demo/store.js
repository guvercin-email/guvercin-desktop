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

const DESIGN_REVIEW_SUBJECT = 'Invitation: Design review @ Thu 14:00'

function encodeUtf8Base64(text) {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function demoSha256(seed) {
  const chunks = []
  for (let round = 0; round < 8; round += 1) {
    let hash = (0x811c9dc5 ^ Math.imul(round + 1, 0x9e3779b9)) >>> 0
    const input = `${round}:${seed}`
    for (let i = 0; i < input.length; i += 1) {
      hash ^= input.charCodeAt(i)
      hash = Math.imul(hash, 0x01000193) >>> 0
    }
    chunks.push(hash.toString(16).padStart(8, '0'))
  }
  return chunks.join('')
}

function formatRfc5322Date(ms) {
  return new Date(ms).toUTCString().replace(/GMT$/, '+0000')
}

function formatIcsUtc(date) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
}

function buildDesignReviewIcs() {
  const event = EVENTS.find((item) => item.title === 'Design review')
  const parsedStart = event?.start ? new Date(event.start) : null
  const start = parsedStart && Number.isFinite(parsedStart.getTime())
    ? parsedStart
    : new Date(Date.now() + 2 * 24 * 3600 * 1000)
  const parsedEnd = event?.end ? new Date(event.end) : null
  const end = parsedEnd && Number.isFinite(parsedEnd.getTime())
    ? parsedEnd
    : new Date(start.getTime() + 3600 * 1000)
  const stamp = new Date()

  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//guvercin//Demo Calendar//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:REQUEST',
    'BEGIN:VEVENT',
    'UID:design-review-demo@guvercin.app',
    `DTSTAMP:${formatIcsUtc(stamp)}`,
    `DTSTART:${formatIcsUtc(start)}`,
    `DTEND:${formatIcsUtc(end)}`,
    'SEQUENCE:1',
    'STATUS:CONFIRMED',
    'SUMMARY:Design review',
    'LOCATION:Studio Quarter, Room 2',
    'DESCRIPTION:Second-pass icon set review and dark-mode contrast sign-off.',
    'ORGANIZER;CN=Maya Osei:mailto:maya@studioquarter.co',
    `ATTENDEE;CN=Herdem;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${ACCOUNT.email_address}`,
    'ATTENDEE;CN=Maya Osei;ROLE=CHAIR;PARTSTAT=ACCEPTED:mailto:maya@studioquarter.co',
    'ATTENDEE;CN=Amara Diallo;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:amara@diallo.design',
    'ATTENDEE;CN=Elena Novak;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:elena@novakstudio.cz',
    'TRANSP:OPAQUE',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')
}

function buildDemoRawHeaders(mail) {
  const { mailbox, preview, content } = mail
  const fromAddr = preview.address || ACCOUNT.email_address
  const fromDomain = (fromAddr.split('@')[1] || 'guvercin.app').toLowerCase()
  const fromHeader = preview.name ? `${preview.name} <${fromAddr}>` : fromAddr
  const toHeader = preview.recipient_to || ACCOUNT.email_address
  const deliveredMs = Number.isFinite(Date.parse(preview.date)) ? Date.parse(preview.date) : Date.now()
  const uid = preview.id || '1000'

  const common = [
    `From: ${fromHeader}`,
    ...(toHeader ? [`To: ${toHeader}`] : []),
    ...(content.cc ? [`Cc: ${content.cc}`] : []),
    `Subject: ${preview.subject || '(no subject)'}`,
    `Date: ${formatRfc5322Date(deliveredMs)}`,
    `Message-ID: ${preview.message_id || `<${uid}.demo@guvercin.app>`}`,
    ...(preview.in_reply_to ? [`In-Reply-To: ${preview.in_reply_to}`] : []),
    ...(preview.references ? [`References: ${preview.references}`] : []),
    'MIME-Version: 1.0',
    `Content-Type: ${preview.content_type || 'text/html'}; charset=UTF-8`,
  ]

  if (mailbox === 'Drafts') {
    return common.join('\r\n')
  }

  if (mailbox === 'Spam') {
    const hop1Ms = deliveredMs - 4000
    return [
      `Delivered-To: ${ACCOUNT.email_address}`,
      'Return-Path: <bounce@unverified-relay.invalid>',
      `Received: from relay-09.unverified-relay.invalid ([203.0.113.99]) by mx-edge.guvercin.app ([192.0.2.25]) with SMTP id gvc-spam-${uid}; ${formatRfc5322Date(deliveredMs)}`,
      `Received: from mail-bulk.unverified-relay.invalid ([198.51.100.77]) by relay-09.unverified-relay.invalid with SMTP id bulk-${uid}; ${formatRfc5322Date(hop1Ms)}`,
      `Authentication-Results: mx-edge.guvercin.app; spf=fail (mx-edge.guvercin.app: domain of ${fromAddr} does not designate 203.0.113.99 as permitted sender) smtp.mailfrom=${fromAddr}; dkim=none; dmarc=fail (p=reject dis=quarantine) header.from=${fromDomain}`,
      `Received-SPF: fail (mx-edge.guvercin.app: domain of ${fromAddr} does not designate 203.0.113.99 as permitted sender) client-ip=203.0.113.99;`,
      'Reply-To: Security Desk <verify@external-collect.invalid>',
      ...common,
    ].join('\r\n')
  }

  if (mailbox === 'Sent') {
    const submitMs = deliveredMs - 1200
    return [
      `Return-Path: <${fromAddr}>`,
      `Received: from smtp.guvercin.app ([192.0.2.15]) by mx-relay.guvercin.app ([192.0.2.25]) with ESMTPS id gvc-out-${uid} (version=TLS1_3 cipher=TLS_AES_256_GCM_SHA384); ${formatRfc5322Date(deliveredMs)}`,
      `Received: from guvercin-desktop ([192.0.2.10]) by smtp.guvercin.app with ESMTPSA id gvc-sub-${uid} (version=TLS1_3 cipher=TLS_AES_256_GCM_SHA384); ${formatRfc5322Date(submitMs)}`,
      `Authentication-Results: mx-relay.guvercin.app; spf=pass smtp.mailfrom=${fromAddr}; dkim=pass header.d=${fromDomain} header.s=gvc2026 header.b=d9A4e2F1; dmarc=pass (p=reject) header.from=${fromDomain}`,
      `DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed; d=${fromDomain}; s=gvc2026; h=from:to:subject:date:message-id; bh=47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=; b=guvercinDemoOutboundSignature${uid}`,
      ...common,
    ].join('\r\n')
  }

  const hop1Ms = deliveredMs - 3200
  const hop2Ms = deliveredMs - 900
  return [
    `Delivered-To: ${ACCOUNT.email_address}`,
    `Return-Path: <${fromAddr}>`,
    `Received: from mx-edge.guvercin.app ([192.0.2.25]) by mailstore-02.guvercin.app with ESMTPS id gvc-lmtp-${uid} (version=TLS1_3 cipher=TLS_AES_256_GCM_SHA384) for <${ACCOUNT.email_address}>; ${formatRfc5322Date(deliveredMs)}`,
    `Received: from mx-relay.${fromDomain} ([198.51.100.18]) by mx-edge.guvercin.app ([192.0.2.25]) with ESMTPS id gvc-edge-${uid} (version=TLS1_3 cipher=TLS_AES_256_GCM_SHA384); ${formatRfc5322Date(hop2Ms)}`,
    `Received: from mail-out-01.${fromDomain} ([203.0.113.42]) by mx-relay.${fromDomain} with ESMTPSA id gvc-sub-${uid} (version=TLS1_3 cipher=TLS_AES_256_GCM_SHA384); ${formatRfc5322Date(hop1Ms)}`,
    `Authentication-Results: mx-edge.guvercin.app; spf=pass (mx-edge.guvercin.app: domain of ${fromAddr} designates 198.51.100.18 as permitted sender) smtp.mailfrom=${fromAddr}; dkim=pass header.d=${fromDomain} header.s=s2026 header.b=a8F3c2E1; dmarc=pass (p=reject sp=reject dis=none) header.from=${fromDomain}; arc=pass`,
    `Received-SPF: pass (mx-edge.guvercin.app: domain of ${fromAddr} designates 198.51.100.18 as permitted sender) client-ip=198.51.100.18;`,
    `DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed; d=${fromDomain}; s=s2026; h=from:to:subject:date:message-id; bh=47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=; b=guvercinDemoInboundSignature${uid}`,
    ...common,
  ].join('\r\n')
}

function enrichAttachments(attachments, mailId) {
  return (attachments || []).map((file) => ({
    ...file,
    sizeBytes: file.sizeBytes ?? file.size ?? 0,
    sha256: file.sha256 || demoSha256(`${file.filename}:${file.size ?? 0}:${file.content_type || ''}:${mailId}`),
  }))
}

const DEMO_DUPLICATE_CONTACT = {
  name: { prefix: '', first: 'Elena', middle: '', last: 'Novak', suffix: '', nickname: '', fileAs: '' },
  displayName: 'Elena Novak (BuildConf)',
  emails: [{ label: 'work', value: 'elena@novakstudio.cz' }],
  phones: [{ label: 'mobile', value: '+420 602 555 014' }],
  addresses: [],
  websites: [],
  im: [],
  organization: { company: 'Novak Studio', department: '', jobTitle: 'Founder', office: '', profession: '', managerName: '', assistantName: '' },
  personal: { birthday: '', spouse: '', notes: 'Met at BuildConf Prague — speaker follow-up.' },
  categories: ['Work'],
  isFavorite: false,
  photo: '',
}

function createStore() {
  let nextId = 1
  const id = () => nextId++
  const attachmentData = new Map()
  const designReviewIcs = buildDesignReviewIcs()
  const designReviewIcsBytes = new TextEncoder().encode(designReviewIcs).length
  const designReviewIcsBase64 = encodeUtf8Base64(designReviewIcs)

  const mails = clone(MAILS).map((mail) => {
    const rawHeaders = buildDemoRawHeaders(mail)
    const attachments = enrichAttachments(mail.content.attachments, mail.preview.id)
    const isDesignReviewInvite = mail.mailbox === 'INBOX' && mail.preview.subject === DESIGN_REVIEW_SUBJECT

    if (isDesignReviewInvite && !attachments.some((file) => /\.ics$/i.test(file.filename))) {
      const icsId = `${mail.preview.id}-${attachments.length}`
      attachments.push({
        id: icsId,
        filename: 'design-review.ics',
        content_type: 'text/calendar; method=REQUEST; charset=UTF-8',
        size: designReviewIcsBytes,
        sizeBytes: designReviewIcsBytes,
        sha256: demoSha256(`design-review.ics:${designReviewIcsBytes}`),
        is_inline: false,
        ics_text: designReviewIcs,
      })
      attachmentData.set(icsId, designReviewIcsBase64)
    }

    return {
      ...mail,
      preview: { ...mail.preview, uid_validity: 1 },
      content: {
        ...mail.content,
        uid_validity: 1,
        attachments,
        raw_headers: rawHeaders,
        rawHeaders,
        ...(isDesignReviewInvite ? { ics_text: designReviewIcs } : {}),
      },
    }
  })

  return {
    accountId: DEMO_ACCOUNT_ID,
    account: clone(ACCOUNT),

    mailboxes: [...MAILBOXES],
    roles: { ...MAILBOX_ROLES },

    // { mailbox, preview, content } — the mailbox field is what moves.
    mails,
    scheduled: [],
    rules: [],
    unsubscribedFolders: [],
    attachmentData,

    contacts: [...CONTACTS, DEMO_DUPLICATE_CONTACT].map((card) => ({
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
