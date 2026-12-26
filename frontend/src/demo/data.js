// The demo dataset.
//
// Everything the mock API serves is generated from here, once, at module load.
// Dates are anchored to "now" so the inbox always looks freshly delivered and
// the calendar always has something in the current week.

const NOW = Date.now()
const HOUR = 3600 * 1000
const DAY = 24 * HOUR

const iso = (msAgo) => new Date(NOW - msAgo).toISOString()

const pad = (n) => String(n).padStart(2, '0')
const isoLocalDate = (date) =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
const isoLocalDateTime = (date) =>
  `${isoLocalDate(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}`

// Day `offset` from today at `hour`:`minute`, as naive wall-clock text.
const dayAt = (offset, hour, minute = 0) => {
  const d = new Date(NOW + offset * DAY)
  d.setHours(hour, minute, 0, 0)
  return isoLocalDateTime(d)
}
const dayOn = (offset) => isoLocalDate(new Date(NOW + offset * DAY))

export const DEMO_ACCOUNT_ID = 1

export const ACCOUNT = {
  account_id: DEMO_ACCOUNT_ID,
  email_address: 'hello@guvercin.email',
  display_name: 'Herdem',
  provider_type: 'imap',
  imap_host: 'imap.guvercin.app',
  imap_port: 993,
  smtp_host: 'smtp.guvercin.app',
  smtp_port: 465,
  sync_status: 1,
  last_sync_time: iso(2 * 60 * 1000),
  language: 'en',
  // The demo opens dark; the account's stored theme is what the dashboard
  // actually applies, so this is the setting that decides it.
  theme: 'dark',
  font: '',
  layout: '',
  ssl_mode: 'ssl',
  mailbox_order: null,
  label_order: null,
  mailbox_count_display: 'unread',
  conversation_view: 'off',
  thread_order: 'newest',
}

export const MAILBOXES = [
  'INBOX',
  'Archive',
  'Drafts',
  'Sent',
  'Starred',
  'Spam',
  'Trash',
  'Projects',
  'Projects/Redesign',
  'Receipts',
  'Labels/Work',
  'Labels/Personal',
  'Labels/Newsletters',
]

export const MAILBOX_ROLES = {
  INBOX: 'inbox',
  Archive: 'archive',
  Drafts: 'drafts',
  Sent: 'sent',
  Spam: 'junk',
  Trash: 'trash',
}

// ── Mail ──

// Body text is written once per message and rendered as both HTML and plain
// text, so the reading pane looks the same whichever the UI asks for.
function body(paragraphs, { signature = 'Sent from guvercin' } = {}) {
  const html = `<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:14px;line-height:1.6">${paragraphs
    .map((p) => `<p>${p}</p>`)
    .join('')}<p style="opacity:0.6;font-size:12px">— ${signature}</p></div>`
  const plain = `${paragraphs.join('\n\n')}\n\n— ${signature}`
  return { html, plain }
}

// The list's one-line preview, as the backend caches it: the opening of the
// plain-text body with markup and line breaks folded away.
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ' }
export function previewSnippet(text, max = 140) {
  const flat = String(text || '')
    .replace(/<br\s*\/?>/gi, ' · ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(amp|lt|gt|quot|nbsp);/g, (_, name) => ENTITIES[name])
    .replace(/\s+/g, ' ')
    .trim()
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat
}

let uidCounter = 1000

function mail({
  mailbox = 'INBOX',
  name,
  address,
  subject,
  ageMs,
  seen = true,
  flagged = false,
  importance = 0,
  labels = [],
  category = '',
  paragraphs,
  attachments = [],
  to = ACCOUNT.email_address,
  cc = '',
  authStatus = null,
  snippet = '',
}) {
  const id = String(uidCounter++)
  const { html, plain } = body(paragraphs)
  return {
    mailbox,
    preview: {
      id,
      message_id: `<${id}.demo@guvercin.app>`,
      in_reply_to: '',
      references: '',
      name,
      address,
      subject,
      date: iso(ageMs),
      seen,
      flagged,
      recipient_to: to,
      size: 2048 + plain.length * 7,
      importance,
      content_type: 'text/html',
      category,
      labels,
      preview_snippet: snippet || previewSnippet(paragraphs.join(' ')),
    },
    content: {
      id,
      subject,
      from_name: name,
      from_address: address,
      cc,
      bcc: '',
      date: iso(ageMs),
      html_body: html,
      plain_body: plain,
      attachments: attachments.map((a, i) => ({
        id: `${id}-${i}`,
        filename: a.filename,
        content_type: a.content_type,
        size: a.size,
        is_inline: false,
      })),
      ...(authStatus ? { auth_status: authStatus } : {}),
    },
  }
}

export const MAILS = [
  mail({
    name: 'Priya Raman',
    address: 'priya.raman@northwind.io',
    subject: 'Re: Q3 roadmap — final review before Friday',
    ageMs: 22 * 60 * 1000,
    seen: false,
    flagged: true,
    importance: 2,
    labels: ['Work'],
    category: 'Work',
    cc: 'daniel.oyelaran@northwind.io',
    paragraphs: [
      'Thanks for turning the deck around so quickly — it reads much better with the migration timeline up front.',
      'Two things before we lock it: the Q3 headcount slide still shows the old numbers, and I think we should cut the appendix down to the three charts we actually reference.',
      'Can you get me a revised copy by Thursday afternoon? I want a full day to sit with it before the review.',
    ],
    attachments: [
      { filename: 'q3-roadmap-v4.pdf', content_type: 'application/pdf', size: 670 },
      { filename: 'headcount-plan.csv', content_type: 'text/csv', size: 53 },
    ],
  }),
  mail({
    name: 'GitHub',
    address: 'notifications@github.com',
    subject: '[guvercin/desktop] Pull request #418 was approved',
    ageMs: 55 * 60 * 1000,
    seen: false,
    labels: ['Work'],
    category: 'Work',
    paragraphs: [
      '<strong>dvoronov</strong> approved your pull request <em>“Persist window size and position across launches”</em>.',
      '3 files changed, 118 additions, 24 deletions. All 6 checks passed.',
      'You can merge this pull request from the web interface or with <code>gh pr merge 418</code>.',
    ],
  }),
  mail({
    name: 'Maya Osei',
    address: 'maya@studioquarter.co',
    subject: 'Icon set — second pass',
    ageMs: 2 * HOUR,
    seen: false,
    labels: ['Work'],
    category: 'Work',
    paragraphs: [
      'Second pass attached. I tightened the optical sizing on the small variants and rebuilt the folder and label glyphs so they hold up at 16px.',
      'The dark-mode versions are in the same file on a separate page. Let me know if the contrast on the muted greys is too low for you.',
    ],
    attachments: [{ filename: 'guvercin-icons-v2.zip', content_type: 'application/zip', size: 262 }],
    // Demo S/MIME signature: what the reading pane shows for a signed message.
    authStatus: {
      spf: 'pass', dkim: 'pass', dmarc: 'pass',
      smime: {
        kind: 'signed',
        signed_at: iso(2 * HOUR),
        matches_sender: true,
        signature_verified: true,
        chain_trusted: true,
        signer: {
          common_name: 'Maya Osei',
          email: 'maya@studioquarter.co',
          organization: 'Studio Quarter',
          issuer: 'Demo Mail CA',
          serial: '4F:21:9C:07',
          not_before: '2026-01-01T00:00:00Z',
          not_after: '2028-01-01T00:00:00Z',
          fingerprint_sha256: 'D3:7A:41:0C:9B:52:E8:16:4F:A0:3D:77:C2:19:8E:5B:60:F4:2A:91:0D:B3:6C:58:E7:12:9F:44:A8:3E:C5:70',
        },
      },
    },
  }),
  mail({
    name: 'Deniz Aydın',
    address: 'deniz.aydin@bogazici.edu.tr',
    subject: 'Coffee next week?',
    ageMs: 4 * HOUR,
    seen: false,
    labels: ['Personal'],
    category: 'Personal',
    paragraphs: [
      'I am in town Tuesday through Friday for the conference and would love to catch up properly rather than over a call.',
      'Wednesday morning is wide open for me — is there somewhere near your office that does a decent flat white?',
    ],
  }),
  mail({
    name: 'Stripe',
    address: 'receipts@stripe.com',
    subject: 'Your receipt from Studio Quarter — $240.00',
    ageMs: 7 * HOUR,
    labels: ['Newsletters'],
    category: 'Receipts',
    paragraphs: [
      'Thanks for your payment. This receipt is for the design retainer covering the current billing period.',
      'Amount paid: <strong>$240.00</strong><br/>Payment method: Visa ending 4242<br/>Invoice: INV-2291',
    ],
    attachments: [{ filename: 'receipt-INV-2291.pdf', content_type: 'application/pdf', size: 670 }],
  }),
  mail({
    name: 'Daniel Oyelaran',
    address: 'daniel.oyelaran@northwind.io',
    subject: 'Postgres migration — rollback plan',
    ageMs: 11 * HOUR,
    flagged: true,
    labels: ['Work'],
    category: 'Work',
    paragraphs: [
      'Wrote up the rollback steps for Saturday. Short version: we keep the old replica warm for 48 hours and switch the read traffic back with a single config change if anything looks wrong.',
      'The only irreversible step is the schema drop, and I have moved that to the following week deliberately.',
      'Reply here if you want anything added before I circulate it to the wider team.',
    ],
  }),
  mail({
    name: 'Figma',
    address: 'updates@figma.com',
    subject: 'Maya Osei mentioned you in “Mail — reading pane”',
    ageMs: 15 * HOUR,
    labels: ['Newsletters'],
    paragraphs: [
      '“@alex should the attachment chips wrap onto a second line, or scroll horizontally? I have mocked both.”',
      'Open the file to reply in context.',
    ],
  }),
  mail({
    name: 'Hannah Weiss',
    address: 'hannah.weiss@meridianlegal.com',
    subject: 'Signed contract — countersigned copy attached',
    ageMs: 23 * HOUR,
    labels: ['Work'],
    category: 'Work',
    paragraphs: [
      'Countersigned copy attached for your records. Nothing changed from the version you sent on Monday.',
      'The engagement starts on the first of next month as discussed.',
    ],
    attachments: [{ filename: 'engagement-countersigned.pdf', content_type: 'application/pdf', size: 670 }],
  }),
  mail({
    name: 'Ada Lovelace Society',
    address: 'events@adasociety.org',
    subject: 'You are on the list for Thursday’s talk',
    ageMs: 30 * HOUR,
    labels: ['Personal'],
    paragraphs: [
      'Your seat for “Building for the next fifty years” is confirmed. Doors open at 18:30, the talk starts at 19:00 sharp.',
      'Bring this email or just your name at the door.',
    ],
  }),
  mail({
    name: 'Tomás Herrera',
    address: 'tomas@herrera.dev',
    subject: 'Re: that IMAP idle bug',
    ageMs: 34 * HOUR,
    paragraphs: [
      'You were right — the connection was being dropped by the load balancer at exactly 300 seconds, not by the server.',
      'Sending a NOOP every four minutes fixed it completely. Two-line change, three days of my life.',
    ],
  }),
  mail({
    name: 'Northwind People',
    address: 'people@northwind.io',
    subject: 'Reminder: performance self-review closes Friday',
    ageMs: 2 * DAY,
    importance: 1,
    labels: ['Work'],
    category: 'Work',
    paragraphs: [
      'A quick reminder that self-reviews are due at the end of the week. It takes about twenty minutes.',
      'If you need an extension, reply to this message rather than filing a ticket.',
    ],
  }),
  mail({
    name: 'Sofia Lindqvist',
    address: 'sofia@lindqvist.se',
    subject: 'Photos from the weekend',
    ageMs: 2 * DAY + 5 * HOUR,
    labels: ['Personal'],
    category: 'Personal',
    paragraphs: [
      'Finally got round to sorting these. The ones from the ferry came out much better than I expected.',
      'Full album is in the shared folder — attached a few favourites.',
    ],
    attachments: [
      { filename: 'ferry-morning.jpg', content_type: 'image/jpeg', size: 6952 },
      { filename: 'harbour.jpg', content_type: 'image/jpeg', size: 6441 },
    ],
  }),
  mail({
    name: 'The Weekly Kernel',
    address: 'hello@weeklykernel.dev',
    subject: 'Issue #212 — What actually changed in the new scheduler',
    ageMs: 3 * DAY,
    labels: ['Newsletters'],
    category: 'Newsletters',
    paragraphs: [
      'This week: a careful look at the scheduler rewrite, why the benchmarks are misleading, and three smaller changes worth your attention.',
      'Reading time: about nine minutes.',
    ],
  }),
  mail({
    name: 'Rin Nakamura',
    address: 'rin.nakamura@orbitalworks.jp',
    subject: 'Invoice 2291 — paid',
    ageMs: 3 * DAY + 8 * HOUR,
    labels: ['Work'],
    category: 'Receipts',
    paragraphs: [
      'Payment went out this morning, should clear with you in two working days.',
      'Thanks again for the quick turnaround on the last batch.',
    ],
  }),
  mail({
    name: 'Calendar',
    address: 'calendar-notification@guvercin.app',
    subject: 'Invitation: Design review @ Thu 14:00',
    ageMs: 4 * DAY,
    labels: ['Work'],
    paragraphs: [
      'Maya Osei has invited you to <strong>Design review</strong>.',
      'Thursday, 14:00 – 15:00 · Studio Quarter, Room 2 · 5 guests',
    ],
  }),
  mail({
    name: 'Lucas Bianchi',
    address: 'lucas.bianchi@northwind.io',
    subject: 'Notes from the customer call',
    ageMs: 5 * DAY,
    labels: ['Work'],
    category: 'Work',
    paragraphs: [
      'Rough notes below, will tidy them into the doc tomorrow.',
      'The headline is that they want offline search far more than they want the integrations we assumed they cared about. Worth revisiting the ordering.',
      'They also asked, twice, whether we would ever charge per seat.',
    ],
  }),
  mail({
    name: 'Backup Service',
    address: 'no-reply@vaultline.com',
    subject: 'Weekly backup completed successfully',
    ageMs: 6 * DAY,
    paragraphs: [
      'Your weekly backup finished at 03:14. 184 GB across 412,004 files, no errors.',
      'The next scheduled run is in seven days.',
    ],
  }),
  mail({
    name: 'Elena Novak',
    address: 'elena@novakstudio.cz',
    subject: 'Re: Speaking at the meetup',
    ageMs: 8 * DAY,
    paragraphs: [
      'Delighted you can make it. Thirty minutes plus questions, and the room seats about eighty.',
      'No need for slides if you would rather do it as a demo — the projector takes HDMI and USB-C.',
    ],
  }),

  // ── Newsletters (see demo/subscriptions.js for their list headers) ──
  mail({
    name: 'Lumen Design Digest',
    address: 'digest@lumen.design',
    subject: 'Five type pairings that survive dark mode',
    ageMs: 4 * DAY + 2 * HOUR,
    seen: false,
    labels: ['Newsletters'],
    category: 'Newsletters',
    paragraphs: [
      'This week we tested twenty-two font pairings against dark backgrounds. Five held up; the rest went muddy below 14px.',
      'Plus: a tiny contrast checker you can paste into any design file.',
    ],
  }),
  mail({
    name: 'Lumen Design Digest',
    address: 'digest@lumen.design',
    subject: 'Spacing scales, explained without the maths',
    ageMs: 11 * DAY,
    seen: false,
    labels: ['Newsletters'],
    category: 'Newsletters',
    paragraphs: ['Why 4, 8, 12, 16 works, when it stops working, and what to do instead.'],
  }),
  mail({
    name: 'Cartography Monthly',
    address: 'news@cartographymonthly.example',
    subject: 'December issue — mapping the Bosphorus currents',
    ageMs: 9 * DAY,
    labels: ['Newsletters'],
    category: 'Newsletters',
    paragraphs: [
      'Our cover story follows a team charting the two-layer currents of the Bosphorus with nothing but drifters and patience.',
    ],
  }),
  mail({
    name: 'Northwind Store',
    address: 'offers@northwind-store.example',
    subject: 'Your winter picks are 20% off this weekend',
    ageMs: 5 * DAY,
    seen: false,
    paragraphs: ['Hand-picked from what you browsed last month. The offer ends Sunday at midnight.'],
  }),
  mail({
    name: 'Northwind Store',
    address: 'offers@northwind-store.example',
    subject: 'New arrivals: desk lamps and cable trays',
    ageMs: 13 * DAY,
    paragraphs: ['Fresh stock for the home office, shipped free over 40 EUR.'],
  }),
  mail({
    name: 'The Weekly Kernel',
    address: 'hello@weeklykernel.dev',
    subject: 'Issue #211 — Lock-free queues in practice',
    ageMs: 10 * DAY,
    labels: ['Newsletters'],
    category: 'Newsletters',
    paragraphs: ['Three production lock-free queues, the bugs each one shipped with, and how they were found.'],
  }),

  // ── Sent ──
  mail({
    mailbox: 'Sent',
    name: 'Herdem',
    address: ACCOUNT.email_address,
    to: 'priya.raman@northwind.io',
    subject: 'Q3 roadmap — draft for review',
    ageMs: 26 * HOUR,
    paragraphs: [
      'Draft attached. I have restructured it around the three migration phases rather than by team, which I think reads more honestly.',
      'Happy to walk through it before Friday if that is easier than comments.',
    ],
    attachments: [{ filename: 'q3-roadmap-v3.pdf', content_type: 'application/pdf', size: 670 }],
  }),
  mail({
    mailbox: 'Sent',
    name: 'Herdem',
    address: ACCOUNT.email_address,
    to: 'tomas@herrera.dev',
    subject: 'Re: that IMAP idle bug',
    ageMs: 36 * HOUR,
    paragraphs: [
      'Check whether anything in front of the server is timing out idle connections — we lost a week to exactly that.',
      'A NOOP every four minutes is the usual fix.',
    ],
  }),
  mail({
    mailbox: 'Sent',
    name: 'Herdem',
    address: ACCOUNT.email_address,
    to: 'hannah.weiss@meridianlegal.com',
    subject: 'Data processing addendum — can you confirm?',
    ageMs: 6 * DAY,
    paragraphs: [
      'Before the engagement starts, could you confirm that the data processing addendum covers the EU-hosted backups as well?',
      'Our auditors need the signed addendum on file by the end of the month.',
    ],
  }),
  mail({
    mailbox: 'Sent',
    name: 'Herdem',
    address: ACCOUNT.email_address,
    to: 'lucas.bianchi@northwind.io',
    subject: 'Offline search — your estimate?',
    ageMs: 28 * HOUR,
    paragraphs: [
      'Following the customer call: could you size offline search roughly — days, weeks or a quarter?',
      'A range is fine. I want to know whether it fits before we promise anything.',
    ],
  }),
  mail({
    mailbox: 'Sent',
    name: 'Herdem',
    address: ACCOUNT.email_address,
    to: 'deniz.aydin@bogazici.edu.tr',
    subject: 'Re: Coffee next week?',
    ageMs: 3 * HOUR,
    paragraphs: ['Wednesday morning works. There is a place two minutes from the office that does — genuinely — a good flat white.'],
  }),

  // ── Drafts ──
  mail({
    mailbox: 'Drafts',
    name: 'Herdem',
    address: ACCOUNT.email_address,
    to: 'people@northwind.io',
    subject: 'Self-review — draft',
    ageMs: 5 * HOUR,
    paragraphs: [
      'Biggest thing this half was the offline sync work, which shipped in March and has held up well.',
      'Still need to write the part about the migration',
    ],
  }),
  mail({
    mailbox: 'Drafts',
    name: 'Herdem',
    address: ACCOUNT.email_address,
    to: '',
    subject: '(no subject)',
    ageMs: 2 * DAY,
    paragraphs: ['Reminder to self: ask about the licensing thing before'],
  }),

  // ── Archive ──
  mail({
    mailbox: 'Archive',
    name: 'Tomás Herrera',
    address: 'tomas@herrera.dev',
    subject: 'that IMAP idle bug',
    ageMs: 2 * DAY + 2 * HOUR,
    paragraphs: [
      'Clients on the office network lose IDLE after a few minutes, but only there. At home the same build stays connected all day.',
      'Server logs show nothing. Have you ever seen a connection drop like this without an error?',
    ],
  }),
  mail({
    mailbox: 'Archive',
    name: 'Northwind IT',
    address: 'it@northwind.io',
    subject: 'Your laptop refresh is scheduled',
    ageMs: 12 * DAY,
    paragraphs: ['Your replacement machine arrives on the 14th. Back up anything outside the sync folders before then.'],
  }),
  mail({
    mailbox: 'Archive',
    name: 'Rin Nakamura',
    address: 'rin.nakamura@orbitalworks.jp',
    subject: 'Contract — final version',
    ageMs: 21 * DAY,
    paragraphs: ['Final version attached, no changes from the last round.'],
    attachments: [{ filename: 'orbital-contract-final.pdf', content_type: 'application/pdf', size: 670 }],
  }),
  mail({
    mailbox: 'Archive',
    name: 'Conference Team',
    address: 'team@buildconf.eu',
    subject: 'Thanks for speaking at BuildConf',
    ageMs: 40 * DAY,
    paragraphs: ['Your talk had the highest satisfaction score of the afternoon track. We would love to have you back next year.'],
  }),
  mail({
    mailbox: 'Archive',
    name: 'The Weekly Kernel',
    address: 'hello@weeklykernel.dev',
    subject: 'Issue #210 — The case for boring infrastructure',
    ageMs: 17 * DAY,
    labels: ['Newsletters'],
    category: 'Newsletters',
    paragraphs: ['A defence of the dull: why the most reliable systems we surveyed changed the least.'],
  }),

  // ── Spam ──
  mail({
    mailbox: 'Spam',
    name: 'Account Security',
    address: 'security@acc0unt-verify.co',
    subject: 'URGENT: Your account will be suspended in 24 hours',
    ageMs: 9 * HOUR,
    seen: false,
    paragraphs: ['Click here immediately to verify your account details or access will be permanently revoked.'],
  }),
  mail({
    mailbox: 'Spam',
    name: 'Crypto Wealth',
    address: 'winner@fast-returns.biz',
    subject: 'You have been selected — 400% returns guaranteed',
    ageMs: 2 * DAY,
    seen: false,
    paragraphs: ['A limited opportunity for serious investors only. Reply with your details to secure your allocation.'],
  }),

  // ── Trash ──
  mail({
    mailbox: 'Trash',
    name: 'Deals Weekly',
    address: 'offers@dealsweekly.com',
    subject: '48 hours only — everything must go',
    ageMs: 26 * HOUR,
    paragraphs: ['Our biggest sale of the season ends Sunday night.'],
  }),
  mail({
    mailbox: 'Trash',
    name: 'Survey Bot',
    address: 'surveys@feedbackloop.io',
    subject: 'How did we do? (2 minutes)',
    ageMs: 4 * DAY,
    paragraphs: ['We noticed you recently contacted support. Tell us how it went.'],
  }),

  // ── Folders ──
  mail({
    mailbox: 'Projects/Redesign',
    name: 'Maya Osei',
    address: 'maya@studioquarter.co',
    subject: 'Redesign — colour tokens',
    ageMs: 9 * DAY,
    paragraphs: ['Locked the token names so they stop drifting between the app and the site. Full list in the doc.'],
  }),
  mail({
    mailbox: 'Projects',
    name: 'Lucas Bianchi',
    address: 'lucas.bianchi@northwind.io',
    subject: 'Project kickoff notes',
    ageMs: 16 * DAY,
    paragraphs: ['Kickoff went well. Scope is agreed, the only open question is who owns the migration testing.'],
  }),
  mail({
    mailbox: 'Receipts',
    name: 'Orbital Works',
    address: 'billing@orbitalworks.jp',
    subject: 'Invoice 2288 — paid',
    ageMs: 34 * DAY,
    paragraphs: ['Payment received, thank you.'],
  }),
  mail({
    mailbox: 'Archive',
    name: 'Omar Haddad',
    address: 'omar.haddad@fastmail.com',
    subject: 'Saturday photo walk',
    ageMs: 2 * DAY,
    paragraphs: ['Shall we meet at the ferry terminal? I’ll bring the spare camera.'],
  }),
  mail({
    mailbox: 'Archive',
    name: 'Grace Mbeki',
    address: 'grace.mbeki@lumenhealth.org',
    subject: 'Workshop room confirmed',
    ageMs: 3 * DAY,
    paragraphs: ['We have the room for an hour. I’ll send the agenda ahead of the planning call.'],
  }),
  mail({
    mailbox: 'Archive',
    name: 'Jonas Meyer',
    address: 'jonas.meyer@posteo.de',
    subject: 'Birthday dinner',
    ageMs: 4 * DAY,
    paragraphs: ['I booked a table for six. Let me know if you can make it.'],
  }),
  mail({
    mailbox: 'Projects/Redesign',
    name: 'Amara Diallo',
    address: 'amara@diallo.design',
    subject: 'Illustrations for the design review',
    ageMs: 5 * DAY,
    paragraphs: ['I’ll bring both illustration directions so we can choose together.'],
  }),
]

const roadmapDraft = MAILS.find(({ preview }) => preview.subject === 'Q3 roadmap — draft for review')
const roadmapReply = MAILS.find(({ preview }) => preview.subject === 'Re: Q3 roadmap — final review before Friday')
roadmapReply.preview.in_reply_to = roadmapDraft.preview.message_id
roadmapReply.preview.references = roadmapDraft.preview.message_id

// A three-message conversation across Archive, Sent and the inbox, for the
// conversation view: Tomás asks, Herdem answers, Tomás reports back.
const idleSubject = (mailbox, subject) => MAILS.find((item) => item.mailbox === mailbox && item.preview.subject === subject)
const idleQuestion = idleSubject('Archive', 'that IMAP idle bug')
const idleAnswer = idleSubject('Sent', 'Re: that IMAP idle bug')
const idleFollowUp = idleSubject('INBOX', 'Re: that IMAP idle bug')
idleAnswer.preview.in_reply_to = idleQuestion.preview.message_id
idleAnswer.preview.references = idleQuestion.preview.message_id
idleFollowUp.preview.in_reply_to = idleAnswer.preview.message_id
idleFollowUp.preview.references = `${idleQuestion.preview.message_id} ${idleAnswer.preview.message_id}`

// Sent messages the demo's "Waiting for reply" tracker starts with: one past
// its reminder (overdue) and one still inside it.
export const WAITING_SEEDS = [
  { subject: 'Data processing addendum — can you confirm?', remindInDays: -3 },
  { subject: 'Offline search — your estimate?', remindInDays: 2 },
]

// Starred is a saved view over flagged mail rather than a real folder.
export const STARRED_MAILBOX = 'Starred'

// ── Contacts ──

const contact = (over) => ({
  name: { prefix: '', first: '', middle: '', last: '', suffix: '', nickname: '', fileAs: '' },
  displayName: '',
  emails: [],
  phones: [],
  addresses: [],
  websites: [],
  im: [],
  organization: { company: '', department: '', jobTitle: '', office: '', profession: '', managerName: '', assistantName: '' },
  personal: { birthday: '', spouse: '', notes: '' },
  categories: [],
  isFavorite: false,
  photo: '',
  ...over,
})

export const CONTACTS = [
  contact({
    name: { first: 'Priya', last: 'Raman' },
    displayName: 'Priya Raman',
    emails: [{ label: 'work', value: 'priya.raman@northwind.io' }],
    phones: [{ label: 'mobile', value: '+44 7700 900412' }],
    organization: { company: 'Northwind', jobTitle: 'VP Product', department: 'Product' },
    addresses: [{ label: 'work', street: '12 Ashby Lane', city: 'London', postalCode: 'EC1V 4PW', country: 'United Kingdom' }],
    categories: ['Work'],
    isFavorite: true,
  }),
  contact({
    name: { first: 'Daniel', last: 'Oyelaran' },
    displayName: 'Daniel Oyelaran',
    emails: [{ label: 'work', value: 'daniel.oyelaran@northwind.io' }],
    phones: [{ label: 'work', value: '+44 20 7946 0102' }],
    organization: { company: 'Northwind', jobTitle: 'Staff Engineer' },
    categories: ['Work'],
    isFavorite: true,
  }),
  contact({
    name: { first: 'Maya', last: 'Osei' },
    displayName: 'Maya Osei',
    emails: [{ label: 'work', value: 'maya@studioquarter.co' }],
    phones: [{ label: 'mobile', value: '+233 24 555 0119' }],
    websites: [{ label: 'portfolio', value: 'https://studioquarter.co' }],
    organization: { company: 'Studio Quarter', jobTitle: 'Design Lead' },
    categories: ['Work'],
    isFavorite: true,
  }),
  contact({
    name: { first: 'Deniz', last: 'Aydın' },
    displayName: 'Deniz Aydın',
    emails: [{ label: 'home', value: 'deniz.aydin@bogazici.edu.tr' }],
    phones: [{ label: 'mobile', value: '+90 532 555 0148' }],
    organization: { company: 'Boğaziçi University', jobTitle: 'Researcher' },
    personal: { birthday: '1991-04-18', notes: 'Prefers morning meetings.' },
    categories: ['Friends'],
  }),
  contact({
    name: { first: 'Sofia', last: 'Lindqvist' },
    displayName: 'Sofia Lindqvist',
    emails: [{ label: 'home', value: 'sofia@lindqvist.se' }],
    phones: [{ label: 'mobile', value: '+46 70 555 0177' }],
    addresses: [{ label: 'home', street: 'Kungsgatan 44', city: 'Stockholm', postalCode: '111 35', country: 'Sweden' }],
    categories: ['Friends'],
  }),
  contact({
    name: { first: 'Tomás', last: 'Herrera' },
    displayName: 'Tomás Herrera',
    emails: [{ label: 'work', value: 'tomas@herrera.dev' }],
    websites: [{ label: 'blog', value: 'https://herrera.dev' }],
    organization: { company: 'Independent', jobTitle: 'Consultant' },
    categories: ['Work'],
  }),
  contact({
    name: { first: 'Hannah', last: 'Weiss' },
    displayName: 'Hannah Weiss',
    emails: [{ label: 'work', value: 'hannah.weiss@meridianlegal.com' }],
    phones: [{ label: 'work', value: '+49 30 5550 1188' }],
    organization: { company: 'Meridian Legal', jobTitle: 'Partner' },
    categories: ['Work'],
  }),
  contact({
    name: { first: 'Rin', last: 'Nakamura' },
    displayName: 'Rin Nakamura',
    emails: [{ label: 'work', value: 'rin.nakamura@orbitalworks.jp' }],
    organization: { company: 'Orbital Works', jobTitle: 'Operations Manager' },
    categories: ['Work'],
  }),
  contact({
    name: { first: 'Lucas', last: 'Bianchi' },
    displayName: 'Lucas Bianchi',
    emails: [{ label: 'work', value: 'lucas.bianchi@northwind.io' }],
    phones: [{ label: 'mobile', value: '+39 340 555 0163' }],
    organization: { company: 'Northwind', jobTitle: 'Account Director' },
    categories: ['Work'],
  }),
  contact({
    name: { first: 'Elena', last: 'Novak' },
    displayName: 'Elena Novak',
    emails: [{ label: 'work', value: 'elena@novakstudio.cz' }],
    organization: { company: 'Novak Studio', jobTitle: 'Founder' },
    categories: ['Work'],
  }),
  contact({
    name: { first: 'Omar', last: 'Haddad' },
    displayName: 'Omar Haddad',
    emails: [{ label: 'home', value: 'omar.haddad@fastmail.com' }],
    phones: [{ label: 'mobile', value: '+971 50 555 0132' }],
    categories: ['Friends'],
  }),
  contact({
    name: { first: 'Grace', last: 'Mbeki' },
    displayName: 'Grace Mbeki',
    emails: [{ label: 'work', value: 'grace.mbeki@lumenhealth.org' }],
    organization: { company: 'Lumen Health', jobTitle: 'Programme Director' },
    categories: ['Work'],
  }),
  contact({
    name: { first: 'Jonas', last: 'Meyer' },
    displayName: 'Jonas Meyer',
    emails: [{ label: 'home', value: 'jonas.meyer@posteo.de' }],
    personal: { birthday: '1988-11-02' },
    categories: ['Family'],
  }),
  contact({
    name: { first: 'Amara', last: 'Diallo' },
    displayName: 'Amara Diallo',
    emails: [{ label: 'work', value: 'amara@diallo.design' }],
    websites: [{ label: 'site', value: 'https://diallo.design' }],
    organization: { company: 'Diallo Design', jobTitle: 'Art Director' },
    categories: ['Work'],
  }),
]

export const CONTACT_LISTS = ['Work', 'Friends', 'Family']

// ── Tasks ──

const task = (over) => ({
  uid: '',
  listId: 1,
  title: '',
  notes: '',
  due: '',
  hasDueTime: false,
  priority: 'none',
  completed: false,
  starred: false,
  subtasks: [],
  ...over,
})

export const TASK_LISTS = [
  { name: 'Tasks', color: '#3b82f6', isDefault: true },
  { name: 'Work', color: '#8b5cf6', isDefault: false },
  { name: 'Personal', color: '#10b981', isDefault: false },
]

const roadmapMail = MAILS.find(({ preview }) => preview.subject === 'Re: Q3 roadmap — final review before Friday')

export const TASKS = [
  task({
    listId: 2,
    title: 'Revise Q3 roadmap deck',
    notes: 'Fix the headcount slide, trim the appendix to three charts.',
    due: dayAt(1, 16, 0),
    hasDueTime: true,
    priority: 'high',
    starred: true,
    source_subject: roadmapMail.preview.subject,
    source_uid: roadmapMail.preview.id,
    source_mailbox: roadmapMail.mailbox,
    source_from: `${roadmapMail.preview.name} <${roadmapMail.preview.address}>`,
    subtasks: [
      { title: 'Update headcount numbers', done: true },
      { title: 'Cut appendix', done: false },
      { title: 'Send to Priya', done: false },
    ],
  }),
  task({ listId: 2, title: 'Write migration rollback checklist', due: dayOn(2), priority: 'high' }),
  task({ listId: 2, title: 'Submit performance self-review', due: dayOn(4), priority: 'medium', starred: true }),
  task({ listId: 2, title: 'Review icon set second pass', due: dayOn(0), hasDueTime: false, priority: 'medium' }),
  task({ listId: 2, title: 'Merge PR #418', completed: true }),
  task({ listId: 2, title: 'Reply to Lucas about customer call notes', priority: 'low' }),
  task({
    listId: 3,
    title: 'Book table for Wednesday coffee',
    notes: 'Somewhere near the office — Deniz is only in town until Friday.',
    due: dayAt(2, 9, 30),
    hasDueTime: true,
    priority: 'medium',
  }),
  task({ listId: 3, title: 'Renew passport', due: dayOn(21), priority: 'high', starred: true }),
  task({ listId: 3, title: 'Pick up dry cleaning', due: dayOn(-2), priority: 'low' }),
  task({ listId: 3, title: 'Sort holiday photos', completed: true }),
  task({ listId: 1, title: 'Cancel the unused storage plan', priority: 'low' }),
  task({ listId: 1, title: 'Back up laptop before the refresh', due: dayOn(9), priority: 'medium' }),
  task({ listId: 3, title: 'Water the balcony plants', due: dayOn(1), recurrence: { freq: 'weekly', interval: 1 } }),
  task({ listId: 1, title: 'Read The Weekly Kernel #212' }),
]

// ── Calendar ──

export const CALENDARS = [
  { name: 'Personal', color: '#3b82f6', isDefault: true, isVisible: true },
  { name: 'Work', color: '#8b5cf6', isDefault: false, isVisible: true },
  { name: 'Birthdays', color: '#f59e0b', isDefault: false, isVisible: true },
]

const event = (over) => ({
  uid: '',
  calendarId: 1,
  title: '',
  location: '',
  description: '',
  allDay: false,
  start: '',
  end: '',
  color: '',
  status: 'confirmed',
  busy: true,
  attendees: [],
  reminders: [10],
  recurrence: { freq: 'none', interval: 1, until: '', count: 0, byWeekday: [] },
  ...over,
})

export const EVENTS = [
  event({
    calendarId: 2,
    title: 'Standup',
    start: dayAt(0, 9, 30),
    end: dayAt(0, 9, 45),
    location: 'Zoom',
    recurrence: { freq: 'daily', interval: 1, until: '', count: 0, byWeekday: [] },
  }),
  event({
    calendarId: 2,
    title: 'Roadmap review with Priya',
    start: dayAt(0, 14, 0),
    end: dayAt(0, 15, 0),
    location: 'Room 4',
    description: 'Walk through the restructured deck before it goes wider.',
    attendees: [
      { name: 'Priya Raman', email: 'priya.raman@northwind.io', status: 'accepted' },
      { name: 'Daniel Oyelaran', email: 'daniel.oyelaran@northwind.io', status: 'tentative' },
    ],
    reminders: [10, 60],
  }),
  event({
    calendarId: 1,
    title: 'Gym',
    start: dayAt(0, 18, 30),
    end: dayAt(0, 19, 30),
    busy: false,
  }),
  event({
    calendarId: 3,
    title: 'Jonas’s birthday',
    allDay: true,
    start: dayOn(1),
    end: dayOn(1),
    busy: false,
    attendees: [{ name: 'Jonas Meyer', email: 'jonas.meyer@posteo.de', status: 'accepted' }],
  }),
  event({
    calendarId: 1,
    title: 'Coffee with Deniz',
    start: dayAt(2, 9, 30),
    end: dayAt(2, 10, 30),
    location: 'Kahve Dünyası, Şişli',
    attendees: [{ name: 'Deniz Aydın', email: 'deniz.aydin@bogazici.edu.tr', status: 'accepted' }],
  }),
  event({
    calendarId: 2,
    title: 'Design review',
    start: dayAt(2, 14, 0),
    end: dayAt(2, 15, 0),
    location: 'Studio Quarter, Room 2',
    attendees: [
      { name: 'Maya Osei', email: 'maya@studioquarter.co', status: 'accepted' },
      { name: 'Amara Diallo', email: 'amara@diallo.design', status: 'needs-action' },
      { name: 'Elena Novak', email: 'elena@novakstudio.cz', status: 'accepted' },
    ],
  }),
  event({
    calendarId: 2,
    title: 'Postgres migration window',
    start: dayAt(4, 22, 0),
    end: dayAt(5, 4, 0),
    description: 'Rollback plan circulated separately. Read replica stays warm for 48 hours.',
    color: '#ef4444',
  }),
  event({
    calendarId: 1,
    title: 'Ada Society talk — “Building for the next fifty years”',
    start: dayAt(3, 19, 0),
    end: dayAt(3, 21, 0),
    location: 'Union Hall',
    reminders: [60],
  }),
  event({
    calendarId: 2,
    title: 'Sprint planning',
    start: dayAt(5, 10, 0),
    end: dayAt(5, 11, 30),
    location: 'Room 4',
    recurrence: { freq: 'weekly', interval: 2, until: '', count: 0, byWeekday: [1] },
  }),
  event({
    calendarId: 1,
    title: 'Weekend in Stockholm',
    allDay: true,
    start: dayOn(9),
    end: dayOn(11),
    busy: false,
    description: 'Trip details: sofia@lindqvist.se.',
  }),
  event({
    calendarId: 2,
    title: 'Customer call — Orbital Works',
    start: dayAt(-2, 11, 0),
    end: dayAt(-2, 12, 0),
    attendees: [{ name: 'Rin Nakamura', email: 'rin.nakamura@orbitalworks.jp', status: 'accepted' }],
  }),
  event({
    calendarId: 2,
    title: 'Retro',
    start: dayAt(-4, 16, 0),
    end: dayAt(-4, 17, 0),
  }),
  event({
    title: 'Plan the photo walk with Omar',
    start: dayAt(-1, 18),
    end: dayAt(-1, 18, 30),
    attendees: [{ name: 'Omar Haddad', email: 'omar.haddad@fastmail.com', status: 'accepted' }],
  }),
  event({
    calendarId: 2,
    title: 'Lumen Health workshop planning',
    start: dayAt(-1, 15),
    end: dayAt(-1, 16),
    attendees: [{ name: 'Grace Mbeki', email: 'grace.mbeki@lumenhealth.org', status: 'accepted' }],
  }),
  event({
    calendarId: 2,
    title: 'Migration handoff',
    start: dayAt(-3, 10),
    end: dayAt(-3, 11),
    attendees: [
      { name: 'Lucas Bianchi', email: 'lucas.bianchi@northwind.io', status: 'accepted' },
      { name: 'Hannah Weiss', email: 'hannah.weiss@meridianlegal.com', status: 'accepted' },
      { name: 'Tomás Herrera', email: 'tomas@herrera.dev', status: 'accepted' },
    ],
  }),
]
