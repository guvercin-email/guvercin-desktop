import { expect, test } from '@playwright/test'
import { openInbox, openSettings } from './demo.mjs'

async function openAutomaticBackups(page) {
  const settings = await openSettings(page)
  await settings.getByRole('textbox', { name: 'Search settings…' }).fill('Automatic backups')
  return settings.getByRole('region', { name: 'Automatic backups', exact: true })
}

test('validates, saves, runs and disables a demo backup schedule without storing the passphrase', async ({ page }) => {
  await openInbox(page)
  await page.evaluate(() => {
    const demoFetch = window.fetch
    window.scheduleRequests = []
    window.fetch = async (input, options) => {
      if (new URL(input).pathname === '/api/backup/schedule' && options?.method === 'PUT') {
        window.scheduleRequests.push(JSON.parse(options.body))
        if (window.scheduleRequests.length === 1) {
          await new Promise((resolve) => { window.finishScheduleSave = resolve })
        }
      }
      return demoFetch(input, options)
    }
  })
  const automatic = await openAutomaticBackups(page)
  const enabled = automatic.getByRole('switch', { name: 'Back up automatically' })
  const save = automatic.getByRole('button', { name: 'Save', exact: true })
  const passphrase = automatic.getByLabel('Backup passphrase', { exact: true })
  const confirmation = automatic.getByLabel('Confirm backup passphrase', { exact: true })
  await enabled.click()
  await expect(passphrase).toHaveAttribute('required', '')
  const overlong = 'é'.repeat(513)
  await passphrase.fill(overlong)
  await confirmation.fill(overlong)
  await save.click()
  await expect(automatic.getByRole('alert')).toHaveText('A backup passphrase of 1 to 1024 bytes is required.')
  await expect(passphrase).toBeFocused()
  const secret = '  demo passphrase 🔐  '
  await passphrase.fill(secret)
  await confirmation.fill('Different passphrase')
  await save.click()
  await expect(automatic.getByRole('alert')).toHaveText('The backup passphrases do not match.')
  await expect(confirmation).toBeFocused()
  expect(await page.evaluate(() => window.scheduleRequests)).toEqual([])
  await confirmation.fill(secret)
  await automatic.getByLabel('Frequency').selectOption('monthly')
  await automatic.getByLabel('Backups to keep').fill('7')
  await automatic.locator('form').evaluate((form) => {
    form.requestSubmit()
    form.requestSubmit()
  })
  await expect(automatic.getByRole('button', { name: 'Saving…' })).toBeDisabled()
  await expect(enabled).toBeDisabled()
  await expect(passphrase).toHaveValue('')
  await expect(confirmation).toHaveValue('')
  await expect.poll(() => page.evaluate(() => window.scheduleRequests)).toMatchObject([
    { enabled: true, interval: 'monthly', retention_count: 7, passphrase: secret },
  ])
  await page.evaluate(() => window.finishScheduleSave())
  await expect(save).toBeEnabled()
  await expect(passphrase).toHaveValue('')
  await expect(confirmation).toHaveValue('')
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(secret)
  const readSchedule = () => page.evaluate(async () =>
    (await window.fetch(new URL('/api/backup/schedule', location.href), { method: 'GET' })).json())
  const view = await readSchedule()
  expect(view).toMatchObject({ enabled: true, has_passphrase: true })
  expect(view).not.toHaveProperty('passphrase')
  expect(JSON.stringify(view)).not.toContain(secret)
  const run = automatic.getByRole('button', { name: 'Back up now' })
  await page.clock.setFixedTime(new Date('2026-01-31T12:00:00Z'))
  await run.click()
  await expect(automatic.getByRole('status')).toContainText(/Guvercin-auto-.*\.guvercin-backup/)
  expect((await readSchedule()).next_run_at).toBe('2026-02-28T12:00:00.000Z')

  await automatic.getByLabel('Backup folder').fill('~/invalid-demo-path')
  await passphrase.fill('Discard this replacement')
  await enabled.click()
  await enabled.click()
  await expect(passphrase).toHaveValue('')
  await expect(confirmation).toHaveValue('')
  await save.click()
  await expect(page.getByText('Choose an absolute folder path for automatic backups.', { exact: true })).toBeVisible()
  await enabled.click()
  await save.click()
  await expect(run).toBeHidden()
  const disabled = await page.evaluate(() => window.scheduleRequests.at(-1))
  expect(disabled).toMatchObject({ enabled: false, backup_dir: null })
  expect(disabled).not.toHaveProperty('passphrase')
  await enabled.click()
  await expect(passphrase).toHaveAttribute('required', '')
})

test('retries a failed schedule load and blocks saving until a failed run is refreshed', async ({ page }) => {
  await openInbox(page)
  await page.evaluate(() => {
    const demoFetch = window.fetch
    window.failScheduleLoad = true
    let refresh = false
    window.fetch = async (input, options) => {
      const path = new URL(input).pathname
      if (path === '/api/backup/schedule/run-now') {
        refresh = true
        return Response.json({ message: 'Could not write the backup file to the backup folder.' }, { status: 400 })
      }
      if (path === '/api/backup/schedule' && options?.method === 'GET') {
        if (window.failScheduleLoad) {
          return Response.json({}, { status: 503 })
        }
        if (refresh) {
          await new Promise((resolve) => { window.finishRunRefresh = resolve })
          const current = await (await demoFetch(input, options)).json()
          return Response.json({
            ...current, last_status: 'failed', last_run_at: '2026-05-01T00:00:00Z',
            last_error: 'Could not write the backup file to the backup folder.',
          })
        }
      }
      return demoFetch(input, options)
    }
  })
  const automatic = await openAutomaticBackups(page)
  await expect(automatic.getByRole('alert')).toHaveText('Could not load the automatic backup settings.')
  await page.evaluate(() => { window.failScheduleLoad = false })
  await automatic.getByRole('button', { name: 'Try again' }).click()
  const enabled = automatic.getByRole('switch', { name: 'Back up automatically' })
  await enabled.click()
  await automatic.getByLabel('Backup passphrase', { exact: true }).fill('schedule fixture')
  await automatic.getByLabel('Confirm backup passphrase', { exact: true }).fill('schedule fixture')
  const save = automatic.getByRole('button', { name: 'Save', exact: true })
  await save.click()
  const run = automatic.getByRole('button', { name: 'Back up now' })
  await run.click()
  await expect.poll(() => page.evaluate(() => typeof window.finishRunRefresh)).toBe('function')
  await expect(save).toBeDisabled()
  await expect(run).toBeDisabled()
  await page.evaluate(() => window.finishRunRefresh())
  await expect(automatic.getByRole('status')).toContainText('Last backup failed:')
  await expect(save).toBeEnabled()
  await expect(run).toBeEnabled()
})
