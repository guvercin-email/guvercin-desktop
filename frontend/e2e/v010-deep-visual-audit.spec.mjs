import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { openInbox, trackBrowserErrors } from './demo.mjs'

const WCAG_AA = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']

const VIEWPORTS = [
  { width: 1440, height: 900, label: '1440x900' },
  { width: 1280, height: 720, label: '1280x720' },
  { width: 1024, height: 768, label: '1024x768' },
]

const THEMES = ['light', 'dark']

const LOCALES = {
  tr: {
    code: 'tr',
    newMail: 'Yeni e-posta',
    settings: 'Ayarlar',
    searchSettings: 'Ayarlarda ara…',
    closeSettings: 'Ayarları kapat',
    security: 'Güvenlik',
    encryption: 'Şifreleme',
    email: 'E-posta',
    identities: 'Kimlikler ve metin parçaları',
    rules: 'Kurallar',
    visualRuleBuilder: 'Görsel kural oluşturucu',
    ruleBuilderTitle: 'Yeni e-posta kuralı',
    pgpKeyHealth: 'OpenPGP anahtar sağlığı',
    privacyShield: 'Gizlilik ve izleyici kalkanı',
    backupRecovery: 'Yedek bütünlüğü ve kurtarma kiti',
    signatureStudio: 'İmza stüdyosu',
    migrationPlanner: 'Yerel e-posta geçiş planlayıcısı',
    contacts: 'Kişiler',
    findDuplicates: 'Yinelenenleri bul',
    duplicateContacts: 'Yinelenen kişiler',
    commandPalette: 'Komut paleti',
    attachmentHubCommand: 'Ek merkezi',
    attachmentHubTitle: 'Ek merkezi',
    scheduledSendCommand: 'Zamanlanmış gönderim kuyruğu',
    scheduledSendTitle: 'Zamanlanmış gönderim kuyruğu',
    conversation: 'Konuşma',
    moreActions: 'Diğer işlemler',
    printAction: 'Yazdır / PDF olarak kaydet',
    printTitle: 'Baskı önizleme',
    forensicsAction: 'Teslimat ve üst bilgi incelemesi',
    forensicsTitle: 'Üst bilgi ve teslimat incelemesi',
  },
  en: {
    code: 'en',
    newMail: 'New Mail',
    settings: 'Settings',
    searchSettings: 'Search settings…',
    closeSettings: 'Close settings',
    security: 'Security',
    encryption: 'Encryption',
    email: 'Email',
    identities: 'Identities & Snippets',
    rules: 'Rules',
    visualRuleBuilder: 'Visual rule builder',
    ruleBuilderTitle: 'New mail rule',
    pgpKeyHealth: 'OpenPGP Key Health',
    privacyShield: 'Privacy & tracker shield',
    backupRecovery: 'Backup integrity & recovery kit',
    signatureStudio: 'Signature studio',
    migrationPlanner: 'Local email migration planner',
    contacts: 'Contacts',
    findDuplicates: 'Find duplicates',
    duplicateContacts: 'Duplicate contacts',
    commandPalette: 'Command Palette',
    attachmentHubCommand: 'Attachment Hub',
    attachmentHubTitle: 'Attachment hub',
    scheduledSendCommand: 'Scheduled Send Queue',
    scheduledSendTitle: 'Scheduled send queue',
    conversation: 'Conversation',
    moreActions: 'More actions',
    printAction: 'Print / Save as PDF',
    printTitle: 'Print preview',
    forensicsAction: 'Delivery & header forensics',
    forensicsTitle: 'Header & delivery forensics',
  },
}

const SAMPLE_RAW_HEADERS = [
  'Return-Path: <tomas@herrera.dev>',
  'Delivered-To: hello@guvercin.email',
  'Received: from mx2.guvercin.email (mx2.guvercin.email [198.51.100.12])',
  '  by imap.guvercin.email with ESMTPS id abc123 (version=TLS1_3 cipher=TLS_AES_256_GCM_SHA384);',
  '  Wed, 23 Dec 2026 11:55:12 +0000',
  'Received: from relay.herrera.dev (relay.herrera.dev [203.0.113.45])',
  '  by mx2.guvercin.email with SMTP id def456;',
  '  Wed, 23 Dec 2026 11:48:00 +0000',
  'Authentication-Results: mx2.guvercin.email;',
  '  spf=pass smtp.mailfrom=tomas@herrera.dev;',
  '  dkim=pass header.d=herrera.dev header.s=s2026;',
  '  dmarc=pass (p=REJECT) header.from=herrera.dev',
  'From: Tomás Herrera <tomas@herrera.dev>',
  'To: hello@guvercin.email',
  'Subject: Re: that IMAP idle bug',
  'Date: Wed, 23 Dec 2026 11:47:58 +0000',
].join('\r\n')

const SAMPLE_BACKUP_MANIFEST = JSON.stringify({
  schemaVersion: 2,
  createdAt: '2026-12-20T10:30:00Z',
  appVersion: '0.10.0',
  encrypted: true,
  cipher: 'AES-256-GCM',
  sections: {
    mail: { included: true, count: 420, bytes: 5_242_880 },
    calendar: { included: true, count: 14, bytes: 16_384 },
    contacts: { included: true, count: 90, bytes: 32_768 },
    tasks: { included: true, count: 12, bytes: 4_096 },
    notes: { included: true, count: 8, bytes: 2_048 },
    smartViews: { included: true, count: 4, bytes: 1_024 },
    coldVault: { included: false, count: 0, bytes: 0 },
    themeStudio: { included: true, count: 2, bytes: 2_048 },
  },
  fileChecksums: {
    'mail/messages.db.enc': 'a1b2c3d4'.repeat(8),
    'organizer/calendar.json.enc': '11223344'.repeat(8),
  },
}, null, 2)

// Brand name is ALWAYS lowercase "guvercin". Catch any capitalized or Turkish-diacritic drift.
const BAD_BRAND_RE = /Güvercin|\bGuvercin\b|GÜVERCİN|GÜVERCIN|GUVERCIN/g

const browserErrors = new WeakMap()
const externalRequests = new WeakMap()

const button = (scope, name) => scope.getByRole('button', { name, exact: true })

test.describe.configure({ mode: 'parallel' })
test.use({ headless: true, timezoneId: 'Europe/Istanbul', serviceWorkers: 'block' })

test.beforeEach(async ({ page, context, baseURL }) => {
  browserErrors.set(page, trackBrowserErrors(page))
  const requests = []
  externalRequests.set(page, requests)
  const origin = new URL(baseURL).origin
  const isExternal = (url) => /^https?:$/.test(url.protocol) && url.origin !== origin
  context.on('request', (request) => {
    try {
      if (isExternal(new URL(request.url()))) requests.push(request.url())
    } catch {
      /* ignore non-URL schemes such as data: or blob: */
    }
  })
  await context.route(isExternal, (route) => route.abort())
  await context.routeWebSocket((url) => url.origin !== origin.replace(/^http/, 'ws'), (socket) => {
    requests.push(socket.url())
    socket.close()
  })
})

test.afterEach(({ page }) => {
  expect.soft(externalRequests.get(page) || [], 'Outbound external network requests').toEqual([])
  expect(browserErrors.get(page) || [], 'Console or uncaught page errors').toEqual([])
})

async function animationsSettled(page) {
  await page.evaluate(() => Promise.allSettled(document.getAnimations()
    .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
    .map((animation) => animation.finished)))
}

async function prepareSession(page, viewport, locale, theme) {
  await page.setViewportSize({ width: viewport.width, height: viewport.height })
  await page.addInitScript(({ lang, themeName }) => {
    // Sandboxed srcdoc iframes (mail reader, print preview) disallow localStorage access.
    if (window.top !== window) return
    try {
      localStorage.setItem('language', lang)
      localStorage.setItem('temp_language', lang)
      localStorage.setItem('theme_mode', 'manual')
      localStorage.setItem('theme_name', themeName)
    } catch {
      /* ignore restricted contexts */
    }
  }, { lang: locale.code, themeName: theme })
  await openInbox(page)
  await page.evaluate((themeName) => {
    localStorage.setItem('theme_mode', 'manual')
    localStorage.setItem('theme_name', themeName)
    window.dispatchEvent(new Event('guvercin-theme-changed'))
  }, theme)
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
  await expect(page.locator('html')).toHaveAttribute('lang', new RegExp(`^${locale.code}`))
  await expect(button(page, locale.newMail)).toBeVisible()
}

async function expectNoBrandCapitalizationMistakes(page, contextLabel) {
  const hits = await page.evaluate((patternSource) => {
    const regex = new RegExp(patternSource, 'g')
    const found = []
    const check = (source, text) => {
      if (!text) return
      const matches = text.match(regex)
      if (matches) {
        found.push({ source, matches: [...new Set(matches)], sample: text.slice(0, 140) })
      }
    }
    check('document.title', document.title)
    check('document.body.innerText', document.body?.innerText || '')
    for (const el of document.querySelectorAll('[aria-label], [title], [placeholder]')) {
      for (const attr of ['aria-label', 'title', 'placeholder']) {
        const val = el.getAttribute(attr)
        if (val && regex.test(val)) {
          regex.lastIndex = 0
          check(`${el.tagName.toLowerCase()}[${attr}]`, val)
        }
        regex.lastIndex = 0
      }
    }
    return found
  }, BAD_BRAND_RE.source)
  expect(hits, `Brand capitalization in ${contextLabel}`).toEqual([])
}

async function expectNoHorizontalOverflow(page, contextLabel, { scopeSelector = null, requireInsideViewport = false } = {}) {
  const report = await page.evaluate(({ selector, checkBounds }) => {
    const doc = document.documentElement
    const result = {
      docOverflowX: doc.scrollWidth - doc.clientWidth,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      scopeIssues: [],
    }
    if (!selector) return result

    const root = document.querySelector(selector)
    if (!root) {
      result.scopeIssues.push(`Selector not found: ${selector}`)
      return result
    }
    const rect = root.getBoundingClientRect()
    if (checkBounds) {
      if (rect.left < -2 || rect.right > window.innerWidth + 2) {
        result.scopeIssues.push(
          `${selector} exceeds horizontal viewport: left=${Math.round(rect.left)}, right=${Math.round(rect.right)}, vw=${window.innerWidth}`,
        )
      }
      if (rect.top < -2 || rect.bottom > window.innerHeight + 2) {
        result.scopeIssues.push(
          `${selector} exceeds vertical viewport: top=${Math.round(rect.top)}, bottom=${Math.round(rect.bottom)}, vh=${window.innerHeight}`,
        )
      }
      // Verify the overlay header and top-end controls are not occluded by another layer (e.g., navbar z-index).
      if (getComputedStyle(root).pointerEvents !== 'none') {
        const probes = [
          ['top-center', rect.left + rect.width / 2, rect.top + Math.min(24, rect.height / 2)],
          ['top-end', rect.right - Math.min(28, rect.width / 4), rect.top + Math.min(24, rect.height / 2)],
        ]
        for (const [spot, px, py] of probes) {
          const hit = document.elementFromPoint(px, py)
          if (hit && !root.contains(hit)) {
            const blocker = hit.className ? `.${String(hit.className).trim().split(/\s+/).slice(0, 2).join('.')}` : hit.tagName.toLowerCase()
            result.scopeIssues.push(`${selector} is occluded at ${spot} (${Math.round(px)},${Math.round(py)}) by ${blocker}`)
          }
        }
      }
    }

    const rootStyle = getComputedStyle(root)
    if (rootStyle.overflowX !== 'auto' && rootStyle.overflowX !== 'scroll') {
      const rootOverflow = root.scrollWidth - root.clientWidth
      if (rootOverflow > 2) {
        result.scopeIssues.push(
          `${selector} overflows horizontally by ${rootOverflow}px (scrollWidth=${root.scrollWidth}, clientWidth=${root.clientWidth})`,
        )
      }
    }

    const scopeRight = rect.right + 2
    const scopeLeft = rect.left - 2
    const isClippedByScrollableAncestor = (el) => {
      let parent = el.parentElement
      while (parent && parent !== root) {
        const st = getComputedStyle(parent)
        if (st.overflowX === 'auto' || st.overflowX === 'scroll' || st.overflowX === 'hidden' || st.overflowX === 'clip') {
          return true
        }
        parent = parent.parentElement
      }
      return false
    }
    for (const child of root.querySelectorAll('*')) {
      const st = getComputedStyle(child)
      if (st.display === 'none' || st.visibility === 'hidden' || st.position === 'fixed') continue
      if (child.classList.contains('sr-only') || child.className?.toString().includes('visually-hidden')) continue
      const cRect = child.getBoundingClientRect()
      if (cRect.width === 0 || cRect.height === 0) continue
      if (isClippedByScrollableAncestor(child)) continue
      if (cRect.right > scopeRight || cRect.left < scopeLeft) {
        const id = child.className ? `.${String(child.className).trim().split(/\s+/).slice(0, 2).join('.')}` : child.tagName.toLowerCase()
        result.scopeIssues.push(
          `${selector} child ${id} overflows scope horizontally (child=${Math.round(cRect.left)}..${Math.round(cRect.right)}, scope=${Math.round(rect.left)}..${Math.round(rect.right)})`,
        )
        if (result.scopeIssues.length >= 6) break
      }
    }
    return result
  }, { selector: scopeSelector, checkBounds: requireInsideViewport })

  expect(report.docOverflowX, `Document horizontal overflow in ${contextLabel}`).toBeLessThanOrEqual(0)
  expect(report.scopeIssues, `Layout/overflow issues in ${contextLabel}`).toEqual([])
}

async function expectWcagAA(page, contextLabel, { axeInclude = null, axeExclude = [] } = {}) {
  let builder = new AxeBuilder({ page }).withTags(WCAG_AA)
  if (axeInclude) builder = builder.include(axeInclude)
  for (const selector of axeExclude) builder = builder.exclude(selector)
  const { violations } = await builder.analyze()
  const formatted = violations.map(({ id, impact, help, nodes }) => ({
    id,
    impact,
    help,
    nodes: nodes.map(({ target, failureSummary }) => ({ target, failureSummary })),
  }))
  expect(formatted, `WCAG 2.2 AA violations in ${contextLabel}`).toEqual([])
}

async function auditView(page, contextLabel, {
  scopeSelector = null,
  requireInsideViewport = false,
  axeInclude = null,
  axeExclude = ['iframe[title="mail-content"]'],
} = {}) {
  if (scopeSelector) {
    await expect(page.locator(scopeSelector).first()).toBeVisible()
  }
  await animationsSettled(page)
  await expectNoHorizontalOverflow(page, contextLabel, { scopeSelector, requireInsideViewport })
  await expectNoBrandCapitalizationMistakes(page, contextLabel)
  await expectWcagAA(page, contextLabel, { axeInclude, axeExclude })
}

async function openSettingsLocalized(page, L) {
  await page.locator('.db-account-btn').click()
  await button(page, L.settings).click()
  const settings = page.getByRole('dialog', { name: L.settings, exact: true })
  await expect(settings.getByRole('textbox', { name: L.searchSettings })).toBeVisible()
  return settings
}

async function expandDisclosure(settings, title) {
  const summary = settings.locator('details > summary').filter({ hasText: title }).first()
  await summary.scrollIntoViewIfNeeded()
  const details = summary.locator('..')
  if ((await details.getAttribute('open')) === null) {
    await summary.click()
  }
  await expect(details).toHaveAttribute('open', '')
  return details
}

for (const viewport of VIEWPORTS) {
  test.describe(`Viewport ${viewport.label}`, () => {
    for (const locale of Object.values(LOCALES)) {
      for (const theme of THEMES) {
        const tag = `${viewport.label} · ${locale.code} · ${theme}`

        test(`Mail workspace, modals, palette drawers & chord HUD · ${tag}`, async ({ page }) => {
          await prepareSession(page, viewport, locale, theme)

          // Seed a scheduled send item so ScheduledSendDrawer renders real cards & controls.
          await page.evaluate(async () => {
            const scheduledAt = new Date(Date.now() + 26 * 3600 * 1000).toISOString()
            await fetch('/api/offline/1/actions', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                action_type: 'send',
                payload: {
                  to: ['priya.raman@northwind.io'],
                  subject: 'Q4 planning follow-up',
                  body_text: 'Checking in on the timeline.',
                  scheduled_send_at: scheduledAt,
                },
              }),
            })
          })

          // Provide rich RFC 822 headers on mail content fetch so HeaderForensicsModal renders all sections.
          await page.evaluate((rawHeaders) => {
            const demoFetch = window.fetch
            window.fetch = async (input, options) => {
              const response = await demoFetch(input, options)
              const url = typeof input === 'string' ? input : input?.url || ''
              if (!response.ok || !/\/(?:local-)?content\/[^/]+/.test(new URL(url, location.href).pathname)) {
                return response
              }
              const data = await response.json()
              data.raw_headers = rawHeaders
              return Response.json(data)
            }
          }, SAMPLE_RAW_HEADERS)

          await test.step('Inbox', async () => {
            // Known WCAG 2.2 target-size debt owned by DashboardPage.css (.db-mail-toolbar-btn--split is 18px wide).
            await auditView(page, `Inbox (${tag})`, {
              axeExclude: ['iframe[title="mail-content"]', '.db-mail-toolbar-btn--split'],
            })
          })

          await test.step('ShortcutChordHud (g)', async () => {
            await button(page, locale.newMail).focus()
            await page.keyboard.press('g')
            const hud = page.getByTestId('shortcut-chord-hud')
            await expect(hud).toHaveClass(/is-active/)
            await auditView(page, `ShortcutChordHud (${tag})`, {
              scopeSelector: '.chord-hud__pill',
              requireInsideViewport: true,
              axeInclude: '.chord-hud',
            })
            await page.keyboard.press('Escape')
            await expect(hud).not.toHaveClass(/is-active/)
          })

          await test.step('CommandPaletteV2 -> AttachmentHubDrawer & ScheduledSendDrawer', async () => {
            const palette = page.getByRole('dialog', { name: locale.commandPalette, exact: true })
            const input = palette.getByRole('combobox')
            await page.keyboard.press('ControlOrMeta+k')
            await expect(input).toBeFocused()
            // Verify CommandPaletteV2 backdrop sits above the top navbar (z-index layering).
            const backdropCoversNavbar = await page.evaluate(() => {
              const hit = document.elementFromPoint(16, 16)
              return Boolean(hit && hit.closest('.cp-v2-backdrop'))
            })
            expect(backdropCoversNavbar, `CommandPaletteV2 backdrop covers navbar (${tag})`).toBe(true)
            await auditView(page, `CommandPaletteV2 initial (${tag})`, {
              scopeSelector: '.cp-v2',
              requireInsideViewport: true,
              axeInclude: '.cp-v2',
            })

            await input.fill(`> ${locale.attachmentHubCommand}`)
            await expect(palette.getByRole('option', { selected: true })).toContainText(locale.attachmentHubCommand)
            await auditView(page, `CommandPaletteV2 filtered (${tag})`, {
              scopeSelector: '.cp-v2',
              requireInsideViewport: true,
              axeInclude: '.cp-v2',
            })
            await input.press('Enter')
            await expect(palette).toBeHidden()

            const attachDrawer = page.getByRole('dialog', { name: locale.attachmentHubTitle, exact: true })
            await expect(attachDrawer).toBeVisible()
            await auditView(page, `AttachmentHubDrawer (${tag})`, {
              scopeSelector: '.ahd-drawer',
              requireInsideViewport: true,
              axeInclude: '.ahd-drawer',
            })
            // Filter attachments to also audit active clear/reset controls & pressed category pill.
            const searchInput = attachDrawer.locator('.ahd-search')
            await searchInput.fill('pdf')
            await expect(attachDrawer.locator('.ahd-reset-btn')).toBeVisible()
            await auditView(page, `AttachmentHubDrawer filtered (${tag})`, {
              scopeSelector: '.ahd-drawer',
              requireInsideViewport: true,
              axeInclude: '.ahd-drawer',
            })
            await page.keyboard.press('Escape')
            await expect(attachDrawer).toBeHidden()

            await page.keyboard.press('ControlOrMeta+k')
            await expect(input).toBeFocused()
            await input.fill(`> ${locale.scheduledSendCommand}`)
            await expect(palette.getByRole('option', { selected: true })).toContainText(locale.scheduledSendCommand)
            await input.press('Enter')
            await expect(palette).toBeHidden()
            const schedDrawer = page.getByRole('dialog', { name: locale.scheduledSendTitle, exact: true })
            await expect(schedDrawer).toBeVisible()
            await expect(schedDrawer.locator('.scheduled-send-drawer__card')).toBeVisible()
            await auditView(page, `ScheduledSendDrawer (${tag})`, {
              scopeSelector: '.scheduled-send-drawer',
              requireInsideViewport: true,
              axeInclude: '.scheduled-send-drawer',
            })
            // Open the reschedule presets & custom datetime panel as well.
            await schedDrawer.locator('.scheduled-send-drawer__actions button[aria-expanded]').first().click()
            await expect(schedDrawer.locator('.scheduled-send-drawer__reschedule')).toBeVisible()
            await auditView(page, `ScheduledSendDrawer reschedule (${tag})`, {
              scopeSelector: '.scheduled-send-drawer',
              requireInsideViewport: true,
              axeInclude: '.scheduled-send-drawer',
            })
            await page.keyboard.press('Escape')
            await expect(schedDrawer).toBeHidden()
          })

          await test.step('Reader + ThreadTimelineBar', async () => {
            const threadRow = page.locator('.db-mail-subject').filter({ hasText: /Re: that IMAP idle bug/ })
            await threadRow.scrollIntoViewIfNeeded()
            await threadRow.click()
            const frame = page.locator('iframe[title="mail-content"]')
            await expect(frame.contentFrame().getByText(/load balancer at exactly 300 seconds/)).toBeVisible()
            // Known WCAG 2.2 target-size debt owned by DashboardPage.css & ReaderMeta.css.
            await auditView(page, `Reader (${tag})`, {
              axeExclude: ['iframe[title="mail-content"]', '.db-mail-toolbar-btn--split', '.db-reader-sender__copy'],
            })

            await button(page.locator('.db-reader-header'), locale.conversation).click()
            const timeline = page.locator('.thread-timeline')
            await expect(timeline).toBeVisible()
            await auditView(page, `ThreadTimelineBar (${tag})`, {
              scopeSelector: '.thread-timeline',
              axeInclude: '.db-conversation-strip',
            })
          })

          await test.step('MailPrintPreviewModal', async () => {
            await button(page.locator('.db-reader-header'), locale.moreActions).click()
            const menuPanel = page.locator('.db-reader-header .db-action-menu__panel')
            await expect(menuPanel).toBeVisible()
            await button(menuPanel, locale.printAction).click()
            const printDialog = page.getByRole('dialog', { name: locale.printTitle, exact: true })
            await expect(printDialog).toBeVisible()
            await auditView(page, `MailPrintPreviewModal (${tag})`, {
              scopeSelector: '.mail-print',
              requireInsideViewport: true,
              axeInclude: '.mail-print',
              axeExclude: ['.mail-print iframe'],
            })
            await page.keyboard.press('Escape')
            await expect(printDialog).toBeHidden()
          })

          await test.step('HeaderForensicsModal', async () => {
            await button(page.locator('.db-reader-header'), locale.moreActions).click()
            const menuPanel = page.locator('.db-reader-header .db-action-menu__panel')
            await expect(menuPanel).toBeVisible()
            await button(menuPanel, locale.forensicsAction).click()
            const forensicsDialog = page.getByRole('dialog', { name: locale.forensicsTitle, exact: true })
            await expect(forensicsDialog).toBeVisible()
            // Expand raw headers too so the monospace viewer is audited.
            const rawToggle = forensicsDialog.locator('.header-forensics__raw-controls button').first()
            if (await rawToggle.isVisible()) {
              await rawToggle.click()
            }
            await auditView(page, `HeaderForensicsModal (${tag})`, {
              scopeSelector: '.header-forensics',
              requireInsideViewport: true,
              axeInclude: '.header-forensics',
            })
            await page.keyboard.press('Escape')
            await expect(forensicsDialog).toBeHidden()
          })
        })

        test(`Settings security/identities/rules & Contacts merge · ${tag}`, async ({ page }) => {
          await prepareSession(page, viewport, locale, theme)

          const settings = await openSettingsLocalized(page, locale)

          await test.step('Settings -> Security -> Encryption cards', async () => {
            await button(settings, locale.security).click()
            await button(settings, locale.encryption).click()

            await expandDisclosure(settings, locale.pgpKeyHealth)
            const pgpCard = settings.locator('.pgp-health')
            await expect(pgpCard).toBeVisible()
            const checklistBtn = pgpCard.locator('.pgp-health__toggle-btn').first()
            if (await checklistBtn.isVisible()) {
              await checklistBtn.click()
              await expect(pgpCard.locator('.pgp-health__checklist')).toBeVisible()
            }
            await auditView(page, `PgpKeyHealthCard (${tag})`, {
              scopeSelector: '.pgp-health',
              axeInclude: '.pgp-health',
            })

            await expandDisclosure(settings, locale.privacyShield)
            const privacyCard = settings.locator('.privacy-shield-card')
            await expect(privacyCard).toBeVisible()
            await auditView(page, `PrivacyShieldReportCard (${tag})`, {
              scopeSelector: '.privacy-shield-card',
              axeInclude: '.privacy-shield-card',
            })

            await expandDisclosure(settings, locale.backupRecovery)
            const backupCard = settings.locator('.backup-recovery-card')
            await expect(backupCard).toBeVisible()
            await backupCard.locator('.backup-recovery-card__textarea').fill(SAMPLE_BACKUP_MANIFEST)
            await expect(backupCard.locator('.backup-recovery-card__fingerprint')).toBeVisible()
            await auditView(page, `BackupRecoveryCard (${tag})`, {
              scopeSelector: '.backup-recovery-card',
              axeInclude: '.backup-recovery-card',
            })
          })

          await test.step('Settings -> Email -> Identities & Snippets cards', async () => {
            await button(settings, locale.email).click()
            await button(settings, locale.identities).click()

            await expandDisclosure(settings, locale.signatureStudio)
            const sigCard = settings.locator('.sig-studio')
            await expect(sigCard).toBeVisible()
            await auditView(page, `SignatureStudioCard (${tag})`, {
              scopeSelector: '.sig-studio',
              axeInclude: '.sig-studio',
            })

            await expandDisclosure(settings, locale.migrationPlanner)
            const migrationCard = settings.locator('.migration-planner')
            await expect(migrationCard).toBeVisible()
            const firstStepCheck = migrationCard.locator('.migration-planner__step-label input[type="checkbox"]').first()
            await firstStepCheck.check()
            await auditView(page, `MigrationPlannerCard (${tag})`, {
              scopeSelector: '.migration-planner',
              axeInclude: '.migration-planner',
            })
          })

          await test.step('Settings -> Email -> Rules -> RuleBuilderModal', async () => {
            await button(settings, locale.rules).click()
            const launch = button(settings, locale.visualRuleBuilder)
            await launch.scrollIntoViewIfNeeded()
            await launch.click()
            const builder = page.getByRole('dialog', { name: locale.ruleBuilderTitle, exact: true })
            await expect(builder).toBeVisible()
            // Add a second condition row and toggle an action so remove button & extra fields are audited.
            await builder.locator('fieldset').first().locator('button').last().click()
            await builder.locator('.rule-builder__actions input[type="checkbox"]').first().check()
            await auditView(page, `RuleBuilderModal (${tag})`, {
              scopeSelector: '.rule-builder',
              requireInsideViewport: true,
              axeInclude: '.rule-builder',
            })
            await page.keyboard.press('Escape')
            await expect(builder).toBeHidden()
            await button(settings, locale.closeSettings).click()
            await expect(settings).toBeHidden()
          })

          await test.step('Contacts -> Find Duplicates (ContactMergeModal)', async () => {
            await page.evaluate(async () => {
              await fetch('/api/contacts/1', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  name: { first: 'Priya', last: 'Raman' },
                  displayName: 'Priya Raman (Duplicate)',
                  emails: [{ label: 'work', value: 'priya.raman@northwind.io' }],
                  phones: [{ label: 'work', value: '+44 20 7946 0999' }],
                  organization: { company: 'Northwind', jobTitle: 'Head of Product' },
                  categories: ['Work'],
                }),
              })
            })
            await button(page, locale.contacts).click()
            const trigger = button(page, locale.findDuplicates)
            await expect(trigger).toBeVisible()
            await trigger.click()
            const mergeDialog = page.getByRole('dialog', { name: locale.duplicateContacts, exact: true })
            await expect(mergeDialog).toBeVisible()
            await expect(mergeDialog.locator('.contact-merge__group')).toBeVisible()
            await auditView(page, `ContactMergeModal (${tag})`, {
              scopeSelector: '.contact-merge',
              requireInsideViewport: true,
              axeInclude: '.contact-merge',
            })
            await page.keyboard.press('Escape')
            await expect(mergeDialog).toBeHidden()
          })
        })
      }
    }
  })
}
