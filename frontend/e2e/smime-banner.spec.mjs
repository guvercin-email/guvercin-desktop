import { expect, test } from '@playwright/test'
import { openInbox, openRoadmapMessage, trackBrowserErrors } from './demo.mjs'

// The demo ships one signed message (Maya's icon set) with a fully trusted
// signature. Every other verification state is produced by rewriting the
// `auth_status` of the roadmap message's content response, the same way the
// backend would report it, so each state is checked through the real reading
// pane rather than a component render.

const browserErrors = new WeakMap()

test.beforeEach(async ({ page }) => {
  browserErrors.set(page, trackBrowserErrors(page))
  await openInbox(page)
})

test.afterEach(({ page }) => {
  expect(browserErrors.get(page) || [], 'Demo browser errors').toEqual([])
})

const signer = {
  common_name: 'Priya Raman',
  email: 'priya@northwind.io',
  organization: 'Northwind',
  issuer: 'Demo Mail CA',
  serial: '0A:0B:0C',
  not_before: '2026-01-01T00:00:00Z',
  not_after: '2099-01-01T00:00:00Z',
  fingerprint_sha256: 'AA:BB:CC:DD',
}

const trusted = {
  kind: 'signed',
  signed_at: '2026-06-01T10:00:00Z',
  matches_sender: true,
  signature_verified: true,
  chain_trusted: true,
  signer,
}

async function withAuthStatus(page, smime) {
  await page.evaluate((smime) => {
    const demoFetch = window.fetch
    window.fetch = async (input, options) => {
      const response = await demoFetch(input, options)
      const path = new URL(input, location.href).pathname
      if (!response.ok || !/\/api\/(offline|mail)\/\d+\/(local-content|content)\/[^/]+$/.test(path)) return response
      const content = await response.json()
      if (!/Q3 roadmap/.test(content.subject || '')) return Response.json(content)
      content.auth_status = { spf: 'pass', dkim: 'pass', dmarc: 'pass', smime }
      return Response.json(content)
    }
  }, smime)
}

const signature = (page) => page.locator('details.mail-smime')
const senderWarning = (page) => page.getByRole('alert').filter({ hasText: 'Sender warning' })

test('a trusted demo signature shows a valid badge and its certificate details', async ({ page }) => {
  await page.locator('.db-mail-subject').filter({ hasText: 'Icon set — second pass' }).click()
  const details = signature(page)
  await expect(details.locator('.mail-smime__badge--valid')).toHaveText('S/MIME signed')
  await expect(details.locator('.mail-smime__status')).toHaveText('Valid signature')
  await expect(details.locator('.mail-smime__signer')).toHaveText('Maya Osei')
  await expect(senderWarning(page)).toHaveCount(0)

  await expect(details.getByText('Studio Quarter')).toBeHidden()
  await details.locator('summary').click()
  await expect(details.getByText('Studio Quarter')).toBeVisible()
  await expect(details.getByText('Demo Mail CA')).toBeVisible()
  await expect(details.getByText(/^D3:7A:41:0C/)).toBeVisible()
})

for (const { name, smime, warning } of [
  {
    name: 'a signature that fails verification',
    smime: { ...trusted, signature_verified: false, chain_trusted: false },
    warning: 'Signature could not be verified',
  },
  {
    name: 'a certificate issued to someone else',
    smime: { ...trusted, matches_sender: false },
    warning: 'The signer certificate does not match the sender address.',
  },
  {
    name: 'an untrusted certificate chain',
    smime: { ...trusted, chain_trusted: false },
    warning: 'Certificate trust could not be established.',
  },
  {
    name: 'an expired certificate',
    smime: { ...trusted, signer: { ...signer, not_after: '2020-01-01T00:00:00Z' } },
    warning: 'The certificate is outside its validity period.',
  },
  {
    name: 'a signature without its certificate',
    smime: { ...trusted, signer: null },
    warning: 'The certificate for this signature is not attached to the message.',
  },
]) {
  test(`warns about ${name}`, async ({ page }) => {
    await withAuthStatus(page, smime)
    await openRoadmapMessage(page)
    await expect(senderWarning(page)).toContainText(warning)
    await expect(signature(page).locator('.mail-smime__badge--invalid')).toHaveText('S/MIME signed')
    await expect(signature(page).locator('.mail-smime__badge--valid')).toHaveCount(0)
  })
}

test('an encrypted message is labelled without claiming a signature', async ({ page }) => {
  await withAuthStatus(page, { kind: 'encrypted' })
  await openRoadmapMessage(page)
  const note = page.getByRole('note').filter({ hasText: 'S/MIME encrypted' })
  await expect(note).toContainText('This message is encrypted with S/MIME and cannot be read here.')
  await expect(signature(page)).toHaveCount(0)
  await expect(senderWarning(page)).toHaveCount(0)
})

test('an unverified certificate is shown as sent, with no verdict', async ({ page }) => {
  const { signature_verified: _verified, chain_trusted: _trusted, ...unverified } = trusted
  await withAuthStatus(page, unverified)
  await openRoadmapMessage(page)
  const details = signature(page)
  await expect(details.locator('.mail-smime__status')).toHaveCount(0)
  await details.locator('summary').click()
  await expect(details.getByText(/The signature and certificate chain are not verified\./)).toBeVisible()
})

test('a verification diagnostic is rendered as text, never as markup', async ({ page }) => {
  const diagnostic = '<img src=x onerror="window.__smimeInjected=1">CMS digest mismatch'
  await withAuthStatus(page, { ...trusted, signature_verified: false, verification_error: diagnostic })
  await openRoadmapMessage(page)
  const details = signature(page)
  await details.locator('summary').click()
  await expect(details.locator('.mail-smime__warning code')).toHaveText(diagnostic)
  await expect(details.locator('img')).toHaveCount(0)
  expect(await page.evaluate(() => window.__smimeInjected)).toBeUndefined()
})
