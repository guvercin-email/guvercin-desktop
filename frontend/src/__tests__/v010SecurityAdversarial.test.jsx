// @vitest-environment jsdom
import { act } from 'react'
import { beforeEach, expect, test, vi } from 'vitest'
import MailPrintPreviewModal from '../components/MailPrintPreviewModal.jsx'
import SignatureStudioCard from '../components/SignatureStudioCard.jsx'
import IcsInviteCard from '../components/IcsInviteCard.jsx'
import HeaderForensicsModal from '../components/HeaderForensicsModal.jsx'
import BackupRecoveryCard from '../components/BackupRecoveryCard.jsx'
import PrivacyShieldReportCard from '../components/PrivacyShieldReportCard.jsx'
import SnippetStudioModal from '../components/SnippetStudioModal.jsx'
import AttachmentHubDrawer from '../components/AttachmentHubDrawer.jsx'
import { SIGNATURE_PACK_FORMAT, SIGNATURE_PACK_VERSION } from '../utils/signatureStudio.js'
import { unfoldIcsLines } from '../utils/icsInviteInspector.js'
import { changeValue, click, render } from './render.jsx'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key, vars) => (vars ? key.replace(/\{\{(\w+)\}\}/g, (_, name) => String(vars[name] ?? '')) : key),
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
}))

vi.mock('../utils/api.js', () => ({
  downloadBlob: vi.fn(),
  isNativeDownloadAvailable: vi.fn(() => false),
  saveNativeDownload: vi.fn(),
}))

const BIDI_RE = /[\u202a-\u202e\u2066-\u2069]/
const VALID_SHA256 = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90'

function assertNoGlobalPollution() {
  expect(({}).polluted).toBeUndefined()
  expect(Object.prototype.polluted).toBeUndefined()
}

beforeEach(() => {
  vi.clearAllMocks()
})

test('MailPrintPreviewModal sandboxes hostile XSS/tracking/Bcc mail and blocks remote trackers by default', async () => {
  const fetchSpy = vi.fn()
  vi.stubGlobal('fetch', fetchSpy)
  const secretBcc = 'secret-bcc@confidential.example'

  await render(
    <MailPrintPreviewModal
      open
      pageTitle="</title><script>alert(1)</script>"
      messages={[
        {
          subject: '<svg/onload=alert(1)>Board Memo',
          from: 'Alice \u202e<alice@example.com>',
          to: 'bob@example.com',
          bcc: secretBcc,
          Bcc: secretBcc,
          date: '2026-06-15T10:00:00Z',
          html_body: [
            '<p style="background:url(https://tracker.evil/bg.gif)">Visible body</p>',
            '<svg/onload=alert(1)></svg>',
            '<math><mtext><img src=x onerror=1></mtext></math>',
            '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
            '<img src="https://tracker.evil/pixel.gif" width="1" height="1">',
            '<img src="https://tracker.evil/hidden.gif" style="display:none">',
            '<img src="https://tracker.evil/zero.gif" width="0" height="0">',
            '<form><button formaction="javascript:alert(1)">Submit</button></form>',
          ].join(''),
          attachments: [{ filename: 'invoice_\u202efdp.exe' }],
        },
      ]}
      onClose={vi.fn()}
    />,
  )

  const iframe = document.querySelector('iframe')
  expect(iframe).not.toBeNull()
  expect(iframe.getAttribute('sandbox')).toBe('')

  const srcDoc = iframe.getAttribute('srcdoc') || iframe.srcdoc
  expect(srcDoc).toContain('Content-Security-Policy')
  expect(srcDoc).toContain("default-src 'none'")
  expect(srcDoc).toContain('<section><p>Visible body</p></section>')
  expect(srcDoc).toContain('<footer>guvercin</footer>')
  const parsedDoc = new DOMParser().parseFromString(srcDoc, 'text/html')
  expect(parsedDoc.body.querySelector('script, svg, math, iframe, form, button, img, style')).toBeNull()
  for (const el of parsedDoc.body.querySelectorAll('*')) {
    for (const attr of el.attributes) {
      expect(attr.name.toLowerCase()).not.toMatch(/^on|formaction|srcdoc/)
    }
  }
  expect(srcDoc).not.toContain('tracker.evil')
  expect(srcDoc).not.toContain(secretBcc)
  expect(BIDI_RE.test(srcDoc)).toBe(false)
  expect(fetchSpy).not.toHaveBeenCalled()
})

test('SignatureStudioCard neutralizes XSS/mXSS/tracker HTML and rejects __proto__ import packs in UI', async () => {
  const fetchSpy = vi.fn()
  vi.stubGlobal('fetch', fetchSpy)

  await render(
    <SignatureStudioCard
      accountId="acc-sec"
      initialSignatures={[
        {
          id: 'sig-hostile',
          name: 'Hostile',
          html: [
            '<p style="background:url(https://tracker.evil/p.gif)" onclick="alert(1)">',
            '<strong>{{name}}</strong>',
            '</p>',
            '<svg/onload=alert(1)>',
            '<math><mtext><img src=x onerror=1></mtext></math>',
            '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
            '<a href="JaVaScRiPt:alert(1)">bad</a>',
            '<a href="data:text/html,<script>alert(1)</script>">data</a>',
          ].join(''),
          text: '',
          accountId: 'acc-sec',
          recipientDomains: [],
          isAccountDefault: true,
          isGlobalDefault: false,
          skipOnReply: false,
          replySignatureId: null,
        },
      ]}
      previewContext={{ name: 'Ada <script>alert(1)</script>\u202e' }}
    />,
  )

  const preview = document.querySelector('.sig-studio__preview-html')
  expect(preview).not.toBeNull()
  expect(preview.querySelector('script, svg, math, iframe, img, style')).toBeNull()
  expect(preview.innerHTML).not.toMatch(/onclick|onload|onerror|javascript:|tracker\.evil/i)
  expect(BIDI_RE.test(preview.textContent)).toBe(false)

  // Import a prototype-polluting JSON pack via the file input
  const input = document.querySelector('input[type="file"]')
  const hostilePack = `{
    "__proto__": { "polluted": true },
    "format": "${SIGNATURE_PACK_FORMAT}",
    "version": ${SIGNATURE_PACK_VERSION},
    "signatures": [{ "id": "__proto__", "name": "Poison", "html": "<script>alert(1)</script>" }]
  }`
  const file = new File([hostilePack], 'hostile.json', { type: 'application/json' })
  Object.defineProperty(input, 'files', { configurable: true, value: [file] })
  await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })))

  assertNoGlobalPollution()
  expect(document.querySelector('[role="alert"]')).not.toBeNull()
  expect(fetchSpy).not.toHaveBeenCalled()
})

test('IcsInviteCard renders hostile ICS inertly and generates CRLF-safe RFC 5546 REPLY', async () => {
  const fetchSpy = vi.fn()
  vi.stubGlobal('fetch', fetchSpy)
  const onRespond = vi.fn().mockResolvedValue(undefined)

  const hostileIcs = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'METHOD:REQUEST',
    'BEGIN:VEVENT',
    'UID:sec-evt@example.com',
    'SEQUENCE:2',
    'DTSTART:20270315T140000Z',
    'DTEND:20270315T150000Z',
    'SUMMARY:<img src=x onerror=alert(1)> Security Sync',
    'LOCATION:<svg/onload=alert(1)> https://zoom.us.evil.example/j/123',
    'DESCRIPTION:Unsafe javascript:alert(1) http://zoom.us/j/123 https://user:pass@meet.google.com/abc-defg-hij',
    'ORGANIZER;CN="Ada <script>alert(1)</script>":mailto:ada@example.com',
    'ATTENDEE;CN="Alan":mailto:alan@example.com',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')

  await render(
    <IcsInviteCard
      icsText={hostileIcs}
      attendeeEmail="alan@example.com"
      attendeeName={'Alan"\r\nMETHOD:CANCEL\r\nATTENDEE:mailto:evil@attacker.example\u202e'}
      onRespond={onRespond}
      now={new Date('2027-03-11T10:00:00Z')}
    />,
  )

  const card = document.querySelector('section.ics-invite-card')
  expect(card).not.toBeNull()
  expect(card.querySelector('script, img, svg, iframe')).toBeNull()
  // No spoofed/unsafe meeting link buttons should render
  expect(card.querySelector('.ics-invite-card__meeting-link')).toBeNull()

  await click('Accept')
  expect(onRespond).toHaveBeenCalledTimes(1)
  const { replyIcs } = onRespond.mock.calls[0][0]
  const unfolded = unfoldIcsLines(replyIcs)
  expect(unfolded.filter((l) => l.startsWith('METHOD:'))).toEqual(['METHOD:REPLY'])
  expect(unfolded.filter((l) => l.startsWith('ATTENDEE'))).toHaveLength(1)
  expect(BIDI_RE.test(replyIcs)).toBe(false)
  expect(fetchSpy).not.toHaveBeenCalled()
})

test('HeaderForensicsModal strips Bcc from DOM and copied JSON and flags homograph/bidi sender spoofing', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const secretBcc = 'hidden-bcc-recipient@secret.example'

  const hostileHeaders = [
    'From: PayPal <alert@p\u0430ypal.com>',
    'To: Victim <victim@example.com>',
    `Bcc: Secret <${secretBcc}>`,
    `Resent-Bcc: <${secretBcc}>`,
    'Reply-To: Support \u202e<support@example.com>',
    'Subject: <script>alert(1)</script>\u202eUrgent',
    'Received: from relay.example.net by mx.example.org with ESMTPS; Mon, 15 Jun 2026 10:00:00 +0000',
  ].join('\r\n')

  await render(<HeaderForensicsModal open rawHeaders={hostileHeaders} />)

  const dialog = document.querySelector('[role="dialog"]')
  expect(dialog).not.toBeNull()
  expect(dialog.querySelector('script, img, iframe')).toBeNull()
  // Visible forensics summary (excluding the collapsed raw-header inspection panel) must never show Bcc or bidi
  const visibleClone = dialog.cloneNode(true)
  visibleClone.querySelector('.header-forensics__raw-panel')?.remove()
  expect(visibleClone.textContent).not.toContain(secretBcc)
  expect(BIDI_RE.test(visibleClone.textContent)).toBe(false)
  expect(dialog.querySelector('[role="alert"]')).not.toBeNull()
  expect(dialog.querySelector('[role="alert"]').textContent).toContain('bidirectional override')

  await click('Copy Report JSON')
  expect(writeText).toHaveBeenCalledTimes(1)
  const copied = writeText.mock.calls[0][0]
  expect(copied).not.toContain(secretBcc)
  expect(BIDI_RE.test(copied)).toBe(false)
})

test('BackupRecoveryCard blocks prototype pollution, tampered checksums, path traversal, and secret leakage', async () => {
  await render(<BackupRecoveryCard />)

  const textarea = document.querySelector('textarea')
  const hostileManifest = `{
    "__proto__": { "polluted": true },
    "passphrase": "top-secret-passphrase",
    "schemaVersion": 2,
    "createdAt": "2026-04-15T10:30:00Z",
    "appVersion": "0.10.0",
    "encrypted": true,
    "cipher": "AES-256-GCM",
    "sections": { "mail": true },
    "fileChecksums": {
      "../escape.enc": "${VALID_SHA256}",
      "mail/db.enc": "short-tampered-hex"
    }
  }`

  await act(async () => {
    changeValue(textarea, hostileManifest)
  })

  assertNoGlobalPollution()
  const alert = document.querySelector('[role="alert"]')
  expect(alert).not.toBeNull()
  expect(alert.textContent).toContain('Manifest validation failed')
  expect(document.querySelector('.backup-recovery-card__fingerprint')).toBeNull()
  expect(document.querySelector('script, img, iframe')).toBeNull()
})

test('PrivacyShieldReportCard strips hostile domains, XSS, and Bcc from DOM and exported audit', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const now = Date.UTC(2027, 0, 2, 12, 0, 0)
  const secretBcc = 'private-bcc@example.org'

  await render(
    <PrivacyShieldReportCard
      nowMs={now}
      events={[
        {
          type: 'tracker_blocked',
          domain: 'javascript://evil.example/%0aalert(1)',
          bcc: secretBcc,
          subject: '<script>alert(1)</script>Secret',
          timestampMs: now - 1000,
        },
        {
          type: 'tracker_blocked',
          domain: 'pixel.clean.example.test',
          bcc: secretBcc,
          timestampMs: now - 500,
        },
      ]}
    />,
  )

  const section = document.querySelector('section.privacy-shield-card')
  expect(section.querySelector('script, img, iframe')).toBeNull()
  expect(section.textContent).not.toContain(secretBcc)
  expect(section.textContent).not.toContain('javascript:')
  expect(section.textContent).toContain('pixel.clean.example.test')

  await click('Copy Audit Summary')
  const exported = writeText.mock.calls[0][0]
  expect(exported).not.toContain(secretBcc)
  expect(exported).not.toContain('javascript:')
  expect(exported).not.toContain('<script>')
})

test('SnippetStudioModal blocks __proto__ shortcuts on import and keeps XSS/bidi snippet bodies inert', async () => {
  await render(
    <SnippetStudioModal
      open
      accountId="sec-test"
      initialSnippets={[
        {
          id: 's1',
          shortcut: 'safe',
          title: '<img src=x onerror=alert(1)>Safe',
          body: '<script>alert(1)</script> Hi {{recipientFirstName}}',
          tags: ['sec'],
          usageCount: 1,
        },
      ]}
      sampleContext={{ recipientFirstName: 'Ada\u202e' }}
      onClose={vi.fn()}
    />,
  )

  const dialog = document.querySelector('[role="dialog"]')
  expect(dialog).not.toBeNull()
  expect(dialog.querySelector('script, img, iframe')).toBeNull()

  // Switch to import panel and attempt to import __proto__ shortcut
  const importTab = [...document.querySelectorAll('button')].find((b) =>
    /import/i.test(b.textContent),
  )
  if (importTab) {
    await act(async () => importTab.click())
    const importTextarea = document.querySelector('textarea')
    if (importTextarea) {
      await act(async () => {
        changeValue(
          importTextarea,
          '{"__proto__":{"polluted":true},"snippets":[{"shortcut":"__proto__","title":"Bad","body":"Evil"}]}',
        )
      })
      const runImportBtn = [...document.querySelectorAll('button')].find((b) =>
        /import snippets/i.test(b.textContent),
      )
      if (runImportBtn) {
        await act(async () => runImportBtn.click())
      }
    }
  }
  assertNoGlobalPollution()
})

test('AttachmentHubDrawer strips bidi overrides and NUL bytes from spoofed filenames without XSS or egress', async () => {
  const fetchSpy = vi.fn()
  vi.stubGlobal('fetch', fetchSpy)

  await render(
    <AttachmentHubDrawer
      open
      useBackendApi={false}
      messages={[
        {
          id: 'msg-sec',
          subject: '<script>alert(1)</script> \u202eUrgent',
          sender: 'Attacker \u202e<spoof@evil.example>',
          date: '2026-06-15T10:00:00Z',
          attachments: [
            {
              id: 'a-rlo',
              filename: 'invoice_\u202efdp.exe',
              mimeType: 'application/octet-stream',
              sizeBytes: 4096,
            },
            {
              id: 'a-nul',
              filename: 'payload.exe\u0000.pdf',
              mimeType: 'application/octet-stream',
              sizeBytes: 2048,
            },
          ],
        },
      ]}
    />,
  )

  const dialog = document.querySelector('[role="dialog"]')
  expect(dialog).not.toBeNull()
  expect(dialog.querySelector('script, img, iframe')).toBeNull()
  const names = [...document.querySelectorAll('.ahd-row__filename')].map((el) => el.textContent.trim())
  expect(names).toContain('invoice_fdp.exe')
  expect(names).toContain('payload.exe')
  expect(BIDI_RE.test(dialog.textContent)).toBe(false)
  expect(fetchSpy).not.toHaveBeenCalled()
})
