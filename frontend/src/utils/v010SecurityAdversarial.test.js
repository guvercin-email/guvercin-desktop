import assert from 'node:assert/strict'
import test from 'node:test'
import { performance } from 'node:perf_hooks'

import {
  buildPrintDocument,
  estimateDocumentPages,
  estimatePrintPageCount,
  sanitizePrintHtml,
} from './mailPrintLayout.js'
import {
  buildSignatureExportPack,
  normalizeDomain,
  parseSignatureImportPack,
  renderSignatureTemplate,
  sanitizeSignatureHtml,
  SIGNATURE_PACK_FORMAT,
  SIGNATURE_PACK_VERSION,
} from './signatureStudio.js'
import {
  buildItipReplyIcs,
  extractMeetingLinks,
  foldIcsLine,
  parseIcsInvite,
  summarizeRecurrence,
  unfoldIcsLines,
} from './icsInviteInspector.js'
import {
  analyzeAuthChain,
  buildForensicsReport,
  parseRawHeaders,
  parseReceivedHops,
} from './headerForensics.js'
import {
  constantTimeEqual,
  formatRecoveryFingerprint,
  parseBackupManifest,
  verifyManifestChecksums,
} from './backupIntegrity.js'
import {
  computePrivacyShieldSummary,
  formatPrivacyAuditExport,
  sanitizeTrackerDomain,
} from './privacyShieldReport.js'
import {
  detectSlashTrigger,
  expandSnippetBody,
  exportSnippetsJson,
  importSnippetsJson,
  validateSnippetShortcut,
} from './snippetExpander.js'
import {
  buildAttachmentIndex,
  classifyAttachmentType,
  detectDuplicateAttachments,
  summarizeAttachmentStorage,
} from './attachmentHub.js'

const VALID_SHA256 = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90'
const VALID_SHA256_B = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const BIDI_CHARS_RE = /[\u202a-\u202e\u2066-\u2069]/

function assertNotPolluted() {
  assert.equal(({}).polluted, undefined)
  assert.equal(Object.prototype.polluted, undefined)
  assert.equal(({}).isAdmin, undefined)
}

function measureMs(fn) {
  const start = performance.now()
  const result = fn()
  return { ms: performance.now() - start, result }
}

function assertInertHtml(output, label) {
  const lower = output.toLowerCase()
  const forbiddenPatterns = [
    /<script\b/,
    /<svg\b/,
    /<math\b/,
    /<iframe\b/,
    /<object\b/,
    /<embed\b/,
    /<applet\b/,
    /<form\b/,
    /<style\b/,
    /<base\b/,
    /<meta\b/,
    /<link\b/,
    /<xmp\b/,
    /<noembed\b/,
    /<noframes\b/,
    /\son[a-z]+\s*=/,
    /\bjavascript\s*:/,
    /\bvbscript\s*:/,
    /\bdata\s*:\s*text\/html/,
    /\bdata\s*:\s*image\/svg\+xml/,
    /\bsrcdoc\s*=/,
    /\bformaction\s*=/,
    /expression\s*\(/,
    /url\s*\(\s*['"]?https?:/,
  ]
  for (const re of forbiddenPatterns) {
    assert.equal(re.test(lower), false, `${label} leaked unsafe pattern ${re}: ${output}`)
  }
}

// ============================================================================
// 1. XSS & HTML INJECTION (mailPrintLayout.js & signatureStudio.js)
// ============================================================================

const XSS_CORPUS = [
  '<svg/onload=alert(1)>',
  '<svg onload="alert(1)"><script>alert(2)</script></svg>',
  '<svg><foreignObject><iframe srcdoc="<script>alert(1)</script>"></iframe></foreignObject></svg>',
  '<svg><style><a title="--></style><img src=x onerror=1>"></style></svg>',
  '<math><mtext><img src=x onerror=1></mtext></math>',
  '<math><mtext><option><mglyph><svg><mtext><style><a title="</style><img src=# onerror=alert(1)>"></style></mtext></svg></mglyph></option></mtext></math>',
  '<!-- outer <!-- inner --> <script>alert(1)</script> -->',
  '<!--><script>alert(1)</script>',
  '<!---><img src=x onerror=alert(1)>',
  '<!-- comment --!><script>alert(1)</script>',
  '<!-- comment --!><svg/onload=alert(1)>',
  '<a href="JaVaScRiPt:alert(1)">click</a>',
  '<a href="jAvAsCrIpT&#58;alert(1)">click</a>',
  '<a href="java&#x09;script:alert(1)">tab</a>',
  '<a href="java&#x0a;script:alert(1)">nl</a>',
  '<a href="&#x6a;&#x61;vascript:alert(1)">hex</a>',
  '<a href="javascript&colon;alert(1)">colon</a>',
  '<a href="data:text/html,<script>alert(1)</script>">data</a>',
  '<a href="DATA:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">b64</a>',
  '<a href="VbScRiPt:msgbox(1)">vbs</a>',
  '<a href="https://trusted.example@evil.invalid/phish">creds</a>',
  '<p style="width:expression(alert(1));background:url(https://tracker.evil/px.gif)">styled</p>',
  '<div style="background-image: url(\'https://tracker.evil/bg.png\')">bg</div>',
  '<style>@import url(https://tracker.evil/a.css); body{background:url(https://tracker.evil/b.gif)}</style>',
  '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
  '<form action="javascript:alert(1)"><button formaction="javascript:alert(1)">Submit</button><input type="submit" formaction="javascript:alert(1)"></form>',
  '<noembed><img src=x onerror=alert(1)></noembed>',
  '<xmp><script>alert(1)</script></xmp>',
  '<textarea><script>alert(1)</script></textarea>',
  '<base href="https://evil.example/">',
  '<meta http-equiv="refresh" content="0;url=javascript:alert(1)">',
  '<link rel="stylesheet" href="https://tracker.evil/steal.css">',
  '<img src="data:image/svg+xml,<svg onload=alert(1)>">',
  '<img src="JaVaScRiPt:alert(1)" onerror="alert(2)">',
]

test('mailPrintLayout: sanitizePrintHtml neutralizes full XSS/mXSS/CSS/srcdoc/formaction corpus and is idempotent', () => {
  for (const payload of XSS_CORPUS) {
    const outBlocked = sanitizePrintHtml(payload, { allowRemoteImages: false })
    assertInertHtml(outBlocked, `mailPrintLayout(blocked) on ${payload}`)
    assert.equal(sanitizePrintHtml(outBlocked, { allowRemoteImages: false }), outBlocked)
    assert.ok(!outBlocked.includes('tracker.evil'), `tracker leaked: ${outBlocked}`)

    const outAllowed = sanitizePrintHtml(payload, { allowRemoteImages: true })
    assertInertHtml(outAllowed, `mailPrintLayout(allowed) on ${payload}`)
    assert.equal(sanitizePrintHtml(outAllowed, { allowRemoteImages: true }), outAllowed)
    assert.ok(!outAllowed.includes('tracker.evil'), `tracker leaked when allowed: ${outAllowed}`)
  }

  // Raw-text fallback containers must not leak literal script payloads into printed copy
  assert.equal(sanitizePrintHtml('<noembed><img src=x onerror=alert(1)></noembed>'), '')
  assert.equal(sanitizePrintHtml('<xmp><script>alert(1)</script></xmp>'), '')
  assert.equal(sanitizePrintHtml('<textarea><script>alert(1)</script></textarea>'), '')
})

test('signatureStudio: sanitizeSignatureHtml neutralizes full XSS/mXSS/CSS/srcdoc/formaction corpus and is idempotent', () => {
  for (const payload of XSS_CORPUS) {
    const out = sanitizeSignatureHtml(payload)
    assertInertHtml(out, `signatureStudio on ${payload}`)
    assert.equal(sanitizeSignatureHtml(out), out)
    assert.ok(!out.includes('tracker.evil'), `tracker leaked: ${out}`)
    assert.ok(!out.includes('<img'), `img tag leaked in signature: ${out}`)
    assert.ok(!out.includes('trusted.example@evil.invalid'), `credential URL allowed: ${out}`)
  }

  // HTML5 abrupt-closing comments and --!> endings must not cause parser differential XSS
  assertInertHtml(sanitizeSignatureHtml('<!--><script>alert(1)</script><p>safe</p>'), 'abrupt comment 1')
  assertInertHtml(sanitizeSignatureHtml('<!---><svg/onload=alert(1)><p>safe</p>'), 'abrupt comment 2')
  const bangOut = sanitizeSignatureHtml('<!-- comment --!><p>kept</p><script>evil()</script>')
  assertInertHtml(bangOut, 'bang comment')
  assert.equal(bangOut, '<p>kept</p>')
})

test('signatureStudio: mailto links reject header injection, bidi overrides, and non-ASCII homograph domains', () => {
  const hostileLinks = [
    '<a href="mailto:victim@example.com?bcc=spy@evil.example">mail</a>',
    '<a href="mailto:victim@example.com?subject=hi%0d%0aBcc:spy@evil.example">crlf</a>',
    '<a href="mailto:victim@p\u0430ypal.com">homograph</a>',
    '<a href="mailto:victim@example.com\u202e">bidi</a>',
    '<a href="https://user:secret@example.com/path">creds</a>',
    '<a href="https://example.com/\u202eevil">bidi-https</a>',
  ]
  for (const link of hostileLinks) {
    const clean = sanitizeSignatureHtml(link)
    assert.ok(!clean.includes('<a '), `expected hostile link stripped: ${link} -> ${clean}`)
  }
})

test('mailPrintLayout: buildPrintDocument handles hostile locale, pageTitle, and malformed estimateDocumentPages input', () => {
  const doc = buildPrintDocument(
    {
      subject: '</title><script>alert(1)</script>',
      from: 'Alice <alice@example.com>',
      date: '2026-06-15T10:00:00Z',
      html_body: '<p>Hello</p>',
    },
    {
      locale: '"><script>alert(1)</script>',
      pageTitle: '</title><img src=x onerror=alert(1)>',
    },
  )
  assert.ok(doc.includes('<footer>guvercin</footer>'))
  assert.ok(!doc.includes('<script>alert(1)</script>'))
  assert.ok(!doc.includes('<img src=x'))
  assert.ok(!/Guvercin|Güvercin/.test(doc))

  // estimateDocumentPages & estimatePrintPageCount must not throw when </head> is absent or locale is hostile
  assert.equal(estimateDocumentPages('<p>Plain fragment without head</p>', false), 1)
  assert.equal(estimateDocumentPages('', false), 1)
  assert.equal(estimateDocumentPages(null, true), 1)
  assert.ok(estimatePrintPageCount({ subject: 'Test', plain_body: 'Body' }, { locale: '"><script>' }) >= 1)
})

// ============================================================================
// 2. PRIVACY, TRACKING PIXELS & BCC LEAKAGE
// ============================================================================

test('mailPrintLayout: strips 1x1, 0x0, fractional, CSS-hidden, comment-obfuscated, and credentialed tracking pixels even when allowRemoteImages=true', () => {
  const trackingPixels = [
    '<img src="https://tracker.example/p.gif" width="1" height="1">',
    '<img src="https://tracker.example/p.gif" width="0" height="0">',
    '<img src="https://tracker.example/p.gif" width="0.5" height="0.5">',
    '<img src="https://tracker.example/p.gif" width=".5">',
    '<img src="https://tracker.example/p.gif" style="width: 1px; height: 1px">',
    '<img src="https://tracker.example/p.gif" style="width: 0.5px">',
    '<img src="https://tracker.example/p.gif" style="height: 1pt !important">',
    '<img src="https://tracker.example/p.gif" style="max-width: 1px">',
    '<img src="https://tracker.example/p.gif" style="width:/*obf*/1px">',
    '<img src="https://tracker.example/p.gif" style="display: none">',
    '<img src="https://tracker.example/p.gif" style="visibility: hidden">',
    '<img src="https://tracker.example/p.gif" style="opacity: 0">',
    '<img src="https://tracker.example/p.gif" style="opacity: 0.0 !important">',
    '<img src="https://tracker.example/p.gif" hidden>',
    '<img src="https://user:pass@tracker.example/p.gif" width="200" height="200">',
    '<img src="https://tracker.example/p.gif\u0000" width="200" height="200">',
  ]

  for (const pixel of trackingPixels) {
    assert.equal(
      sanitizePrintHtml(pixel, { allowRemoteImages: true }),
      '',
      `tracking pixel bypassed allowRemoteImages=true: ${pixel}`,
    )
    assert.equal(
      sanitizePrintHtml(pixel, { allowRemoteImages: false }),
      '',
      `tracking pixel not stripped when blocked: ${pixel}`,
    )
  }
})

test('Bcc field never leaks across print, header forensics, privacy audit report, and snippet/signature exports', () => {
  const secretBcc = 'whistleblower-secret-bcc@confidential.example'

  // 1. Print layout
  const printHtml = buildPrintDocument(
    {
      subject: 'Board Update',
      from: 'ceo@example.com',
      to: 'board@example.com',
      cc: 'legal@example.com',
      bcc: secretBcc,
      Bcc: secretBcc,
      recipient_bcc: secretBcc,
      headers: { Bcc: secretBcc, 'Resent-Bcc': secretBcc },
      plain_body: 'Quarterly summary.',
      privateNotes: 'Internal note',
    },
    { includeHeaders: true, includePrivateNotes: true, includeAttachmentsList: true },
  )
  assert.ok(!printHtml.includes(secretBcc), 'Bcc leaked in buildPrintDocument')

  // 2. Header forensics (parseRawHeaders + buildForensicsReport)
  const rawHeaders = [
    'From: Alice <alice@example.com>',
    'To: Bob <bob@example.com>',
    `Bcc: Secret <${secretBcc}>`,
    `Resent-Bcc: Hidden <${secretBcc}>`,
    'Received: from relay.example.com by mx.example.org with ESMTPS; Mon, 15 Jun 2026 10:00:00 +0000',
    'Subject: Hello',
  ].join('\r\n')
  const parsedHeaders = parseRawHeaders(rawHeaders)
  assert.ok(!parsedHeaders.some((h) => /bcc/i.test(h.name)), 'Bcc leaked in parseRawHeaders')
  const forensicsReport = buildForensicsReport(rawHeaders)
  assert.ok(!JSON.stringify(forensicsReport).includes(secretBcc), 'Bcc leaked in buildForensicsReport')

  // 3. Privacy shield report (JSON + text)
  const now = Date.UTC(2027, 0, 2, 12, 0, 0)
  const summary = computePrivacyShieldSummary(
    [
      {
        type: 'tracker_blocked',
        domain: 'pixel.example.test',
        bcc: secretBcc,
        subject: 'Secret Subject',
        senderEmail: 'sender@example.com',
        timestampMs: now - 1000,
      },
    ],
    30,
    now,
  )
  const pollutedSummary = { ...summary, bcc: secretBcc, Bcc: secretBcc }
  const jsonAudit = formatPrivacyAuditExport(pollutedSummary, { format: 'json' })
  const textAudit = formatPrivacyAuditExport(pollutedSummary, { format: 'text' })
  assert.ok(!jsonAudit.includes(secretBcc), 'Bcc leaked in privacy JSON audit')
  assert.ok(!textAudit.includes(secretBcc), 'Bcc leaked in privacy text audit')

  // 4. Privacy shield rejects non-http schemes & count overflow
  assert.equal(sanitizeTrackerDomain('javascript://tracker.example/%0aalert(1)'), null)
  assert.equal(sanitizeTrackerDomain('ftp://tracker.example/p.gif'), null)
  assert.equal(sanitizeTrackerDomain('file:///etc/passwd'), null)
  assert.equal(sanitizeTrackerDomain('tracker.\u202eexample.com'), null)

  const overflowSummary = computePrivacyShieldSummary(
    [
      { type: 'tracker_blocked', domain: 'pixel.example.test', count: Number.MAX_SAFE_INTEGER, timestampMs: now - 1000 },
      { type: 'tracker_blocked', domain: 'pixel.example.test', count: Number.MAX_SAFE_INTEGER, timestampMs: now - 500 },
    ],
    30,
    now,
  )
  assert.ok(Number.isSafeInteger(overflowSummary.trackersBlocked))
  assert.ok(overflowSummary.trackersBlocked > 0)
})

// ============================================================================
// 3. RFC 5545 / RFC 5546 & RFC 5322 INJECTION + ReDoS STRESS TESTS
// ============================================================================

test('icsInviteInspector: buildItipReplyIcs blocks CRLF, NEL, Unicode line-break, parameter, and VTIMEZONE injection', () => {
  const maliciousInvite = {
    uid: 'evt-1@example.com\r\nMETHOD:CANCEL\r\nATTENDEE:mailto:evil@attacker.example',
    sequence: 1,
    summary: 'Sync\r\nATTENDEE;PARTSTAT=ACCEPTED:mailto:injected@evil.example',
    dtstart: {
      raw: '20270315T140000Z\r\nX-INJECTED:true',
      kind: 'tzid',
      timeZone: 'America/New_York',
      rawTimeZone: 'America/New_York;X-EVIL=1:20200101T000000Z\r\nMETHOD:CANCEL',
    },
    dtend: {
      raw: '20270315T150000Z\u0085X-NEL:bad',
      kind: 'utc',
    },
    dtstartRawParams: ';TZID=America/New_York:20200101T000000Z\r\nX-PARAM-INJECT:1',
    dtendRawParams: ';X-BAD=1\r\nMETHOD:CANCEL',
    recurrenceId: {
      raw: '20270315T140000Z\r\nX-REC:bad',
      params: ';TZID=UTC:20200101T000000Z\r\nMETHOD:CANCEL',
    },
    organizer: {
      email: 'ada@example.com',
      cn: 'Ada"\r\nATTENDEE:mailto:spoof@evil.example',
    },
    timezones: [
      {
        tzid: 'America/New_York;X-EVIL=1:20200101T000000Z\r\nMETHOD:CANCEL',
        lines: [
          'BEGIN:VTIMEZONE',
          'TZID:America/New_York',
          'BEGIN:DAYLIGHT',
          'TZOFFSETFROM:-0500',
          'TZOFFSETTO:-0400',
          'END:DAYLIGHT',
          'END:VTIMEZONE\r\nBEGIN:VEVENT\r\nATTENDEE:mailto:tz-inject@evil.example\r\nEND:VEVENT',
          'ATTENDEE:mailto:rogue-in-tz@evil.example',
          'METHOD:CANCEL',
        ],
      },
    ],
  }

  const reply = buildItipReplyIcs(
    maliciousInvite,
    'alan@example.com',
    'ACCEPTED',
    'Alan"\r\nATTENDEE;PARTSTAT=DECLINED:mailto:victim@example.com\u202e',
    {
      now: new Date('2027-03-11T08:00:00Z'),
      comment: 'Sounds good\r\nMETHOD:CANCEL\u2028X-LS:1',
    },
  )

  // Strict CRLF only, no raw LF, no bare CR, no NEL/LS/PS/NUL/bidi
  assert.ok(reply.endsWith('\r\n'))
  assert.equal(reply.replace(/\r\n/g, '').includes('\n'), false)
  assert.equal(reply.replace(/\r\n/g, '').includes('\r'), false)
  assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0085\u2028\u2029]/.test(reply), false)
  assert.equal(BIDI_CHARS_RE.test(reply), false)

  // Unfold and verify NO injected properties exist
  const unfolded = unfoldIcsLines(reply)
  assert.equal(unfolded.filter((l) => l.startsWith('METHOD:')).length, 1)
  assert.equal(unfolded.find((l) => l.startsWith('METHOD:')), 'METHOD:REPLY')
  assert.equal(unfolded.filter((l) => l.startsWith('ATTENDEE')).length, 1)
  assert.equal(unfolded.filter((l) => l.startsWith('BEGIN:VEVENT')).length, 1)
  assert.equal(unfolded.filter((l) => l.startsWith('END:VEVENT')).length, 1)
  assert.equal(unfolded.some((l) => l.startsWith('X-INJECTED:')), false)
  assert.equal(unfolded.some((l) => l.startsWith('X-PARAM-INJECT:')), false)
  assert.equal(unfolded.some((l) => l.includes('rogue-in-tz@evil.example')), false)
  assert.equal(unfolded.some((l) => l.includes('tz-inject@evil.example')), false)

  // Every physical line <= 75 UTF-8 octets
  const encoder = new TextEncoder()
  for (const line of reply.slice(0, -2).split('\r\n')) {
    assert.ok(encoder.encode(line).length <= 75, `Line exceeded 75 octets: ${line}`)
  }

  // Email with NUL, NEL, or bidi override must be rejected
  assert.throws(() => buildItipReplyIcs({ uid: 'u1' }, 'alan@example.com\u0000evil', 'ACCEPTED'))
  assert.throws(() => buildItipReplyIcs({ uid: 'u1' }, 'mailto:alan@example.com%00evil', 'ACCEPTED'))
  assert.throws(() => buildItipReplyIcs({ uid: 'u1' }, 'alan@example.com\u0085METHOD:CANCEL', 'ACCEPTED'))
  assert.throws(() => buildItipReplyIcs({ uid: 'u1' }, 'alan@example.com\u202e', 'ACCEPTED'))
})

test('icsInviteInspector: handles pathological folded lines, deep nesting, and malformed structures safely', () => {
  const foldedLines = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:fold-1\r\nSUMMARY:Start'
    + '\r\n x'.repeat(10000)
    + '\r\nDTSTART:20270315T140000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n'

  const { ms, result } = measureMs(() => parseIcsInvite(foldedLines))
  assert.ok(ms < 50, `pathological folded ICS took ${ms.toFixed(1)}ms (>= 50ms)`)
  assert.ok(result)
  assert.equal(result.uid, 'fold-1')
  assert.equal(result.summary.length, 'Start'.length + 10000)

  // Deeply nested components (>64) rejected cleanly without crash
  const deepNest = 'BEGIN:VCALENDAR\r\n' + 'BEGIN:VALARM\r\n'.repeat(200) + 'END:VALARM\r\n'.repeat(200) + 'END:VCALENDAR'
  assert.equal(parseIcsInvite(deepNest), null)

  // Stray CRLF inside foldIcsLine cannot inject new ICS lines
  const folded = foldIcsLine('SUMMARY:Safe\r\nMETHOD:CANCEL')
  assert.equal(unfoldIcsLines(folded).length, 1)
})

test('headerForensics: handles deeply malformed Received and Authentication-Results headers without throwing', () => {
  const malformed = [
    'Received: (((((((((((((((((((((unclosed comment; not-a-date',
    'Received: from "unterminated quote by ;;; ; ; ;',
    'Received: ; ; ; ;',
    'Authentication-Results: ;;; spf=; dkim===; dmarc=pass ((((; arc=???',
    'ARC-Authentication-Results: i=notanumber; ; ; dkim=pass header.d="""""',
    'DKIM-Signature: ;;;;d=;;;;',
    'ARC-Seal: i=NaN; cv=;',
    'From: <><><>',
    'Return-Path: "broken',
    'Reply-To: @@@',
    'NotAHeaderWithoutColon',
    ':MissingName',
    '',
    'Received: from body.fake by spoof.fake; Mon, 15 Jun 2026 00:00:00 +0000',
  ].join('\r\n')

  const report = buildForensicsReport(malformed)
  assert.ok(report)
  assert.equal(report.hops.length, 3)
  assert.ok(!report.hops.some((h) => h.fromHost === 'body.fake'))
  assert.equal(report.authVerdicts.spf, 'none')
  assert.equal(report.authVerdicts.arc, 'none')
  assert.equal(report.authVerdicts.signingDomain, null)
})

test('ReDoS stress suite: 10k+ repeated tokens complete in < 50ms across all v0.10.0 parsers', () => {
  const stressCases = [
    [
      'headerForensics extractFromIp spaces',
      () => parseReceivedHops(`Received: from ${' '.repeat(15000)}x; Mon, 15 Jun 2026 10:00:00 +0000`),
    ],
    [
      'headerForensics extractDomain no-at',
      () => analyzeAuthChain(`From: ${'a'.repeat(20000)}\r\nReply-To: a${'"'.repeat(20000)}b`),
    ],
    [
      'headerForensics cleanHostToken semicolons',
      () => parseReceivedHops(`Received: from a${';'.repeat(20000)}b by mx.example.org; Mon, 15 Jun 2026 10:00:00 +0000`),
    ],
    [
      'headerForensics nested parens & 10k folded lines',
      () => buildForensicsReport(
        `Received: from a ${'('.repeat(10000)} ${')'.repeat(10000)}\r\n`
        + `Subject: start${'\r\n cont'.repeat(10000)}\r\n`
        + `Authentication-Results: mx.example.org${'; dkim=pass header.d=example.com'.repeat(1500)}`,
      ),
    ],
    [
      'icsInviteInspector extractMeetingLinks trailing dots',
      () => extractMeetingLinks(`https://meet.google.com/${'.'.repeat(20000)}a`),
    ],
    [
      'icsInviteInspector foldIcsLine 15k UTF-8 chars',
      () => foldIcsLine(`SUMMARY:${'ğ'.repeat(15000)}`),
    ],
    [
      'icsInviteInspector summarizeRecurrence 10k tokens',
      () => summarizeRecurrence(`FREQ=WEEKLY;BYDAY=${'MO,'.repeat(10000)}TU`),
    ],
    [
      'signatureStudio sanitizeSignatureHtml unmatched closing tags',
      () => sanitizeSignatureHtml('<p>'.repeat(10000) + '</span>'.repeat(10000)),
    ],
    [
      'signatureStudio sanitizeSignatureHtml deep open tags + anchors',
      () => sanitizeSignatureHtml('<p>'.repeat(10000) + '<a>'.repeat(10000)),
    ],
    [
      'signatureStudio normalizeDomain repeated dots',
      () => normalizeDomain(`a${'.'.repeat(20000)}b`),
    ],
    [
      'mailPrintLayout sanitizePrintHtml 20k style semicolons',
      () => sanitizePrintHtml(`<img src="https://example.org/p.png" style="${';'.repeat(20000)}width:1px">`, { allowRemoteImages: true }),
    ],
    [
      'mailPrintLayout estimateDocumentPages 10k repeated elements',
      () => estimateDocumentPages(`<html><head></head><body>${'<p>x</p>'.repeat(10000)}</body></html>`, false),
    ],
    [
      'mailPrintLayout sanitizePrintHtml 10k repeated entities & nested divs',
      () => sanitizePrintHtml(`${'<div>'.repeat(200)}${'&amp;'.repeat(10000)}${'</div>'.repeat(200)}`),
    ],
    [
      'snippetExpander expandSnippetBody 20k spaces after {{',
      () => expandSnippetBody(`{{${' '.repeat(20000)}senderName}}`),
    ],
    [
      'snippetExpander detectSlashTrigger 20k token',
      () => detectSlashTrigger(`/${'a'.repeat(20000)}`, 20001),
    ],
    [
      'privacyShieldReport sanitizeTrackerDomain 10k labels',
      () => sanitizeTrackerDomain('a.'.repeat(10000)),
    ],
    [
      'backupIntegrity formatRecoveryFingerprint huge string',
      () => {
        try {
          formatRecoveryFingerprint('a'.repeat(50000))
        } catch {
          // expected TypeError
        }
      },
    ],
  ]

  for (const [name, fn] of stressCases) {
    const { ms } = measureMs(fn)
    assert.ok(ms < 50, `ReDoS budget exceeded for [${name}]: ${ms.toFixed(2)}ms (limit 50ms)`)
  }
})

// ============================================================================
// 4. PROTOTYPE POLLUTION, SHA-256 INTEGRITY & HOMOGRAPH / BIDI SPOOFING
// ============================================================================

test('prototype pollution resistance across backupIntegrity, signatureStudio, snippetExpander, and icsInviteInspector', () => {
  // 1. backupIntegrity: __proto__, constructor, prototype in root, sections, fileChecksums
  const pollutedManifestJson = `{
    "__proto__": { "polluted": true },
    "constructor": { "prototype": { "isAdmin": true } },
    "schemaVersion": 2,
    "createdAt": "2026-04-15T10:30:00Z",
    "appVersion": "0.10.0",
    "encrypted": true,
    "cipher": "AES-256-GCM",
    "sections": { "mail": true },
    "fileChecksums": { "mail/db.enc": "${VALID_SHA256}" }
  }`
  const resRoot = parseBackupManifest(pollutedManifestJson)
  assert.equal(resRoot.ok, false)
  assertNotPolluted()

  const pollutedSectionsJson = `{
    "schemaVersion": 2,
    "createdAt": "2026-04-15T10:30:00Z",
    "appVersion": "0.10.0",
    "encrypted": true,
    "cipher": "AES-256-GCM",
    "sections": { "__proto__": { "polluted": true }, "mail": { "included": true, "constructor": { "prototype": { "polluted": true } } } },
    "fileChecksums": { "mail/db.enc": "${VALID_SHA256}" }
  }`
  assert.equal(parseBackupManifest(pollutedSectionsJson).ok, false)
  assertNotPolluted()

  const pollutedChecksumsJson = `{
    "schemaVersion": 2,
    "createdAt": "2026-04-15T10:30:00Z",
    "appVersion": "0.10.0",
    "encrypted": true,
    "cipher": "AES-256-GCM",
    "sections": { "mail": true },
    "fileChecksums": { "__proto__": "${VALID_SHA256}", "mail/db.enc": "${VALID_SHA256}" }
  }`
  assert.equal(parseBackupManifest(pollutedChecksumsJson).ok, false)
  assertNotPolluted()

  // verifyManifestChecksums must fail if actualChecksums contains own __proto__/constructor/prototype
  const validManifest = parseBackupManifest({
    schemaVersion: 2,
    createdAt: '2026-04-15T10:30:00Z',
    appVersion: '0.10.0',
    encrypted: true,
    cipher: 'AES-256-GCM',
    sections: { mail: true },
    fileChecksums: { 'mail/db.enc': VALID_SHA256 },
  }).manifest
  const poisonedActual = JSON.parse(`{"__proto__":"${VALID_SHA256}","mail/db.enc":"${VALID_SHA256}"}`)
  const verifyRes = verifyManifestChecksums(validManifest, poisonedActual)
  assert.equal(verifyRes.ok, false)
  assertNotPolluted()

  // 2. signatureStudio: __proto__/constructor/prototype in JSON pack and as id/replySignatureId
  const pollutedSigPack = `{
    "__proto__": { "polluted": true },
    "format": "${SIGNATURE_PACK_FORMAT}",
    "version": ${SIGNATURE_PACK_VERSION},
    "signatures": [{
      "__proto__": { "polluted": true },
      "id": "__proto__",
      "replySignatureId": "constructor",
      "name": "Normal",
      "html": "<p>Hi</p>"
    }]
  }`
  assert.throws(() => parseSignatureImportPack(pollutedSigPack), TypeError)
  assertNotPolluted()

  // Even without top-level __proto__, forbidden id/replySignatureId values are never retained
  const sigWithForbiddenId = buildSignatureExportPack([
    { id: '__proto__', replySignatureId: 'prototype', name: 'Safe Name', html: '<p>Hi</p>' },
    { id: 'constructor', name: 'Second', html: '<p>Hello</p>' },
  ])
  const importedSigs = parseSignatureImportPack(sigWithForbiddenId).signatures
  for (const sig of importedSigs) {
    assert.ok(!['__proto__', 'constructor', 'prototype'].includes(sig.id), `forbidden id kept: ${sig.id}`)
    assert.ok(!['__proto__', 'constructor', 'prototype'].includes(sig.replySignatureId))
  }
  assertNotPolluted()

  // 3. snippetExpander: __proto__/constructor/prototype as shortcut and in JSON import
  for (const reserved of ['__proto__', 'constructor', 'prototype']) {
    assert.equal(validateSnippetShortcut(reserved, []).valid, false, `shortcut ${reserved} should be rejected`)
  }
  const pollutedSnippetsJson = `{
    "__proto__": { "polluted": true },
    "snippets": [
      { "__proto__": { "polluted": true }, "shortcut": "__proto__", "title": "Bad", "body": "Evil" },
      { "shortcut": "constructor", "title": "Bad2", "body": "Evil2" },
      { "shortcut": "prototype", "title": "Bad3", "body": "Evil3" },
      { "shortcut": "valid-one", "title": "Good", "body": "Hello {{senderName}}" }
    ]
  }`
  const snipImport = importSnippetsJson(pollutedSnippetsJson, [null, { shortcut: 'old', body: 'x', tags: 'not-array' }])
  assert.equal(snipImport.imported, 1)
  assert.equal(snipImport.skipped, 3)
  assert.ok(snipImport.nextSnippets.some((s) => s.shortcut === 'valid-one'))
  assert.ok(!snipImport.nextSnippets.some((s) => ['__proto__', 'constructor', 'prototype'].includes(s.shortcut)))
  assertNotPolluted()

  // Exported snippets JSON remains clean
  const exportedSnip = exportSnippetsJson(snipImport.nextSnippets)
  assert.ok(!exportedSnip.includes('__proto__'))

  // 4. icsInviteInspector: TZID:__proto__ / constructor
  const protoIcs = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VTIMEZONE',
    'TZID:__proto__',
    'BEGIN:STANDARD',
    'TZOFFSETFROM:+0000',
    'TZOFFSETTO:+0200',
    'END:STANDARD',
    'END:VTIMEZONE',
    'BEGIN:VEVENT',
    'UID:proto-test',
    'DTSTART;__proto__=polluted;TZID=__proto__:20270315T140000',
    'RRULE:__proto__=polluted;FREQ=DAILY',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')
  const parsedProtoIcs = parseIcsInvite(protoIcs)
  assert.ok(parsedProtoIcs)
  assertNotPolluted()
})

test('backupIntegrity: rejects tampered SHA-256 hex lengths, control chars, fullwidth hex, and unsafe/bidi paths', () => {
  const base = {
    schemaVersion: 2,
    createdAt: '2026-04-15T10:30:00Z',
    appVersion: '0.10.0',
    encrypted: true,
    cipher: 'AES-256-GCM',
    sections: { mail: true },
  }

  const badDigests = [
    '',
    VALID_SHA256.slice(0, 63),
    `${VALID_SHA256}a`,
    VALID_SHA256.slice(0, 32),
    `${VALID_SHA256}${VALID_SHA256}`,
    `${VALID_SHA256.slice(0, 63)}g`,
    'ａ'.repeat(64), // fullwidth Unicode a
    `${VALID_SHA256}\n`,
    `\r${VALID_SHA256}`,
    `${VALID_SHA256}\u0000`,
  ]
  for (const digest of badDigests) {
    const res = parseBackupManifest({ ...base, fileChecksums: { 'mail/db.enc': digest } })
    assert.equal(res.ok, false, `expected invalid digest rejected: ${JSON.stringify(digest)}`)
  }

  // Case-insensitive valid SHA-256 verification succeeds; 1-bit flip fails
  const parsed = parseBackupManifest({
    ...base,
    fileChecksums: { 'mail/db.enc': VALID_SHA256.toUpperCase() },
  }).manifest
  assert.equal(verifyManifestChecksums(parsed, { 'mail/db.enc': VALID_SHA256.toLowerCase() }).ok, true)
  assert.equal(verifyManifestChecksums(parsed, { 'mail/db.enc': `${VALID_SHA256.slice(0, 63)}1` }).ok, false)
  assert.equal(verifyManifestChecksums(parsed, { 'mail/db.enc': `${VALID_SHA256}\n` }).ok, false)
  assert.equal(constantTimeEqual(VALID_SHA256, VALID_SHA256_B), false)

  // Unsafe paths: traversal, drive-relative, control chars, bidi overrides
  const badPaths = [
    '../secret.enc',
    'mail/../../secret.enc',
    '/etc/passwd',
    '\\windows\\system32\\sam',
    'C:relative.enc',
    'C:\\abs.enc',
    'mail/file\u0000.enc',
    'mail/file\nname.enc',
    'mail/invoice\u202efdp.exe',
    'mail/report\u2066hidden.enc',
  ]
  for (const badPath of badPaths) {
    const res = parseBackupManifest({ ...base, fileChecksums: { [badPath]: VALID_SHA256 } })
    assert.equal(res.ok, false, `expected unsafe path rejected: ${JSON.stringify(badPath)}`)
  }
})

test('non-ASCII homograph and bidi override spoofing defenses across filenames and sender addresses', () => {
  // 1. attachmentHub: RLO filename spoofing & NUL-byte extension smuggling
  const rloName = 'invoice_\u202efdp.exe'
  const trailingRloPdf = 'statement.pdf\u202e'
  const nulSmuggle = 'malware.exe\u0000.pdf'
  const bidiSender = 'CEO \u202e<spoof@evil.example>'

  assert.equal(classifyAttachmentType(rloName, 'application/octet-stream'), 'other')
  assert.equal(classifyAttachmentType(trailingRloPdf, 'application/octet-stream'), 'pdf')
  assert.equal(classifyAttachmentType(nulSmuggle, 'application/octet-stream'), 'other')

  const indexed = buildAttachmentIndex([
    {
      id: 'm1',
      subject: 'Urgent \u202eInvoice',
      sender: bidiSender,
      date: '2026-06-15T10:00:00Z',
      attachments: [
        { id: 'a1', filename: rloName, mimeType: 'application/octet-stream', sizeBytes: 1024 },
        { id: 'a2', filename: nulSmuggle, mimeType: 'application/octet-stream', sizeBytes: 2048 },
      ],
    },
  ])
  assert.equal(indexed.length, 2)
  for (const item of indexed) {
    assert.equal(BIDI_CHARS_RE.test(item.filename), false, `bidi leaked in filename: ${item.filename}`)
    assert.equal(BIDI_CHARS_RE.test(item.sender), false, `bidi leaked in sender: ${item.sender}`)
    assert.equal(BIDI_CHARS_RE.test(item.subject), false, `bidi leaked in subject: ${item.subject}`)
    assert.equal(item.filename.includes('\u0000'), false)
  }
  assert.equal(indexed[0].filename, 'invoice_fdp.exe')
  assert.equal(indexed[1].filename, 'malware.exe')
  assert.equal(indexed[1].category, 'other')
  assert.equal(detectDuplicateAttachments(indexed).duplicateCount, 0)
  assert.equal(summarizeAttachmentStorage(indexed).totalCount, 2)

  // 2. headerForensics: Cyrillic homograph & bidi override in From/Reply-To raises anomaly & sanitizes metadata
  const homographHeaders = [
    'From: PayPal Security <security@p\u0430ypal.com>',
    'Reply-To: Support \u202e<help@example.com>',
    'Subject: Action \u202erequired',
    'Received: from mail.example.net by mx.example.org with ESMTPS; Mon, 15 Jun 2026 10:00:00 +0000',
  ].join('\r\n')
  const forensics = buildForensicsReport(homographHeaders)
  assert.equal(BIDI_CHARS_RE.test(forensics.metadata.subject || ''), false)
  assert.equal(BIDI_CHARS_RE.test(forensics.metadata.from || ''), false)
  assert.ok(
    forensics.anomalyDetails.some((a) => a.code === 'sender_homograph_or_bidi'),
    `expected homograph/bidi anomaly, got: ${JSON.stringify(forensics.anomalyDetails)}`,
  )

  // 3. mailPrintLayout: strips bidi overrides from filenames and sender headers
  const printDoc = buildPrintDocument({
    subject: 'Review \u202eDoc',
    from: 'Boss \u202e<boss@example.com>',
    attachments: [{ filename: rloName }],
    plain_body: 'See attached.',
  })
  assert.equal(BIDI_CHARS_RE.test(printDoc), false, 'bidi override leaked into print document')

  // 4. signatureStudio: strips bidi overrides in rendered variables and rejects homograph domains
  assert.equal(normalizeDomain('p\u0430ypal.com'), '')
  assert.equal(normalizeDomain('example.com\u202e'), '')
  const sigRendered = renderSignatureTemplate(
    { html: '<p>{{name}}</p>', text: '{{name}}' },
    { name: 'Alice \u202eSmith' },
  )
  assert.equal(BIDI_CHARS_RE.test(sigRendered.html), false)
  assert.equal(BIDI_CHARS_RE.test(sigRendered.text), false)

  // 5. snippetExpander: strips bidi overrides in expanded values
  const snipExpanded = expandSnippetBody('Hi {{recipientFirstName}} — {{subject}}', {
    recipientFirstName: 'Ada\u202e',
    subject: 'Invoice\u202efdp.exe',
  })
  assert.equal(BIDI_CHARS_RE.test(snipExpanded.text), false)
})
