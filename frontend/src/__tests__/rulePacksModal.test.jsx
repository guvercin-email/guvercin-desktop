// @vitest-environment jsdom
import { act } from 'react'
import { afterAll, afterEach, beforeEach, expect, test, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import RulePacksModal from '../components/RulePacksModal.jsx'
import { downloadBlob, isNativeDownloadAvailable, saveNativeDownload } from '../utils/api.js'
import { MAX_PACK_BYTES, validateRulePack } from '../utils/rulePacks.js'
import { button, changeValue, click, deferred, render } from './render.jsx'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: key => key }) }))
vi.mock('../utils/api.js', () => ({
  downloadBlob: vi.fn(), isNativeDownloadAvailable: vi.fn(), saveNativeDownload: vi.fn(),
}))

const dialog = () => document.querySelector('dialog')
const panel = () => document.querySelector('[role="tabpanel"]:not([hidden])')
const alert = () => document.querySelector('[role="alert"]')
const input = () => document.querySelector('textarea')
const paste = value => act(async () => changeValue(input(), value))
const press = (key, options) => act(async () => {
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ...options }))
})
const selectFile = file => act(async () => {
  const picker = document.querySelector('input[type=file]')
  Object.defineProperty(picker, 'files', { value: [file], configurable: true })
  picker.dispatchEvent(new Event('change', { bubbles: true }))
})
const toggle = index => act(async () => document.querySelectorAll('input[type=checkbox]')[index].click())
const rule = {
  name: 'Orders', expression: 'subject:order', actions: [{ type: 'mark_read' }], enabled: true, stop_processing: true,
}
const snippet = { name: 'Reply', subject: 'Your order', plain: 'Thank you, {name}.', shortcut: '/order' }
const json = JSON.stringify({ format: 'guvercin-pack-v1', rules: [rule], snippets: [snippet] })
const notice = 'All imported rules start paused so you can review them first.'

beforeEach(() => {
  // jsdom has no native dialog top layer.
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () { this.open = false }
  vi.resetAllMocks()
  vi.stubGlobal('fetch', vi.fn())
})

afterAll(() => {
  delete HTMLDialogElement.prototype.showModal
  delete HTMLDialogElement.prototype.close
})

afterEach(() => {
  document.documentElement.removeAttribute('style')
})

test('dialog traps focus, respects IME, blocks app shortcuts and restores the opener on close', async () => {
  const opener = document.createElement('button')
  document.body.append(opener)
  opener.focus()
  const onClose = vi.fn()
  const shortcut = vi.fn()
  window.addEventListener('keydown', shortcut)
  try {
    await render(<RulePacksModal onClose={onClose} onImport={vi.fn()} />)
    expect(dialog().open).toBe(true)
    expect(document.getElementById(dialog().getAttribute('aria-labelledby')).textContent).toBe('Rule & Snippet Packs')
    expect(document.activeElement).toBe(button('Close'))
    await press('g')
    expect(shortcut).not.toHaveBeenCalled()
    await press('Tab', { shiftKey: true })
    expect(document.activeElement).toBe(button('Import'))
    await press('Tab')
    expect(document.activeElement).toBe(button('Close'))
    await press('Escape', { isComposing: true })
    expect(onClose).not.toHaveBeenCalled()
    await press('Escape')
    expect(onClose).toHaveBeenCalledTimes(1)
    await render(<RulePacksModal open={false} />)
    expect(dialog()).toBeNull()
    expect(document.activeElement).toBe(opener)
  } finally {
    window.removeEventListener('keydown', shortcut)
  }
})

test('tablist supports roving focus, wrap, Home, End and RTL direction', async () => {
  await render(<RulePacksModal />)
  const tabs = [...document.querySelectorAll('[role=tab]')]
  expect(tabs.map(node => node.tabIndex)).toEqual([0, -1, -1])
  tabs[0].focus()
  await press('ArrowLeft')
  expect(document.activeElement).toBe(tabs[2])
  expect(tabs[2].getAttribute('aria-controls')).toBe(panel().id)
  await press('Home')
  expect(document.activeElement).toBe(tabs[0])
  await press('End')
  expect(document.activeElement).toBe(tabs[2])
  document.querySelector('[role=tablist]').style.direction = 'rtl'
  await press('ArrowRight')
  expect(document.activeElement).toBe(tabs[1])
  expect(tabs[1].getAttribute('aria-selected')).toBe('true')
  expect(panel().getAttribute('aria-labelledby')).toBe(tabs[1].id)
})

test('starter selection previews the whole batch without installing or making requests', async () => {
  const onImport = vi.fn()
  await render(<RulePacksModal onImport={onImport} />)
  expect(panel().textContent).toContain(notice)
  expect(panel().textContent).toContain('GitHub notifications')
  expect(panel().textContent).toContain('PR reviews')
  await click('Freelancer')
  expect(panel().textContent).toContain('Invoices')
  expect(panel().textContent).toContain('Client inquiries')
  await click('Calm Newsletters')
  expect(panel().textContent).toContain('Move to folder Archive')
  expect(panel().textContent).toContain('Digest feedback')
  expect(onImport).not.toHaveBeenCalled()
  await click('Import')
  expect(onImport).toHaveBeenCalledTimes(1)
  expect(onImport.mock.calls[0][0].rules[0].enabled).toBe(false)
  expect(panel().textContent).toContain('Pack imported.')
  expect(fetch).not.toHaveBeenCalled()
})

test('JSON preview is invalidated immediately on edit and rejects untrusted fields without rendering markup', async () => {
  const onImport = vi.fn()
  await render(<RulePacksModal onImport={onImport} />)
  await click('Import JSON')
  await paste(json)
  expect(panel().querySelector('article')).toBeNull()
  await click('Preview')
  for (const detail of [notice, rule.name, rule.expression, 'Mark as read', 'Stop here',
    snippet.name, snippet.subject, snippet.plain, snippet.shortcut]) {
    expect(panel().textContent).toContain(detail)
  }
  for (const invalid of ['{', json.replace('Orders', '<img src=x>'), json.replace('mark_read', 'delete'),
    json.replace('"enabled"', '"id":99,"enabled"')]) {
    await paste(invalid)
    expect(panel().querySelector('article')).toBeNull()
    await click('Preview')
    expect(alert().textContent).toContain('Invalid')
    expect(panel().querySelector('img')).toBeNull()
    expect(panel().querySelector('.rule-packs__primary')).toBeNull()
  }
  expect(onImport).not.toHaveBeenCalled()
  await paste(json)
  await click('Preview')
  await click('Import')
  expect(onImport).toHaveBeenCalledWith(validateRulePack(json))
  expect(onImport.mock.calls[0][0].rules[0].enabled).toBe(false)
})

test('file selection checks size before reading, checks UTF-8 and ignores a late result after a paste', async () => {
  await render(<RulePacksModal onImport={vi.fn()} />)
  await click('Import JSON')
  const arrayBuffer = vi.fn()
  await selectFile({ size: MAX_PACK_BYTES + 1, arrayBuffer })
  expect(arrayBuffer).not.toHaveBeenCalled()
  expect(alert().textContent).toContain('256 KiB')
  await selectFile(new File([new Uint8Array([255])], 'pack.json'))
  expect(alert().textContent).toContain('Could not read')
  const late = deferred()
  await selectFile({ size: 5, arrayBuffer: () => late.promise })
  await paste(json)
  await click('Preview')
  await act(async () => late.resolve(new TextEncoder().encode('wrong')))
  expect(input().value).toBe(json)
  expect(alert()).toBeNull()
  await selectFile(new File([json.replace('Orders', 'File rule')], 'pack.json'))
  expect(panel().textContent).toContain('File rule')
  expect(input().value).not.toContain('Orders')
  expect(fetch).not.toHaveBeenCalled()
})

test('conflicts block imports and account changes reset the entire review', async () => {
  const onImport = vi.fn()
  await render(<RulePacksModal accountId={1} snippets={[{ name: 'Other', shortcut: '/order' }]} onImport={onImport} />)
  await click('Import JSON')
  await paste(json)
  await click('Preview')
  expect(alert().textContent).toContain('shortcut')
  expect(button('Import').disabled).toBe(true)
  await render(<RulePacksModal accountId={2} onImport={onImport} />)
  expect(panel().textContent).toContain('GitHub notifications')
  await click('Import JSON')
  expect(input().value).toBe('')
  expect(onImport).not.toHaveBeenCalled()
})

test('one import at a time, with private errors hidden and retry available', async () => {
  const work = deferred()
  const onImport = vi.fn().mockReturnValueOnce(work.promise).mockImplementationOnce(pack => {
    pack.rules[0].enabled = true
    throw new Error('private')
  })
  await render(<RulePacksModal onImport={onImport} />)
  await click('Import')
  await click('Import')
  expect(onImport).toHaveBeenCalledTimes(1)
  expect(button('Freelancer').disabled).toBe(true)
  await act(async () => work.resolve())
  await click('Freelancer')
  await click('Import')
  expect(alert().textContent).toBe('Import failed')
  await click('Import')
  expect(alert()).toBeNull()
  expect(onImport.mock.calls[2][0].rules[0].enabled).toBe(false)
  expect(panel().textContent).toContain('Pack imported.')
})

test('export needs explicit selection and approval of the exact sanitized JSON before local download', async () => {
  const rules = [{ ...rule, id: 101, account_id: 282, expression: 'from:private@domain.test' }]
  const snippets = [{ ...snippet, kind: 'template', html: '<b>private</b>' }, { name: 'Secret', kind: 'signature' }]
  await render(<RulePacksModal rules={rules} snippets={snippets} />)
  await click('Export Pack')
  expect(panel().textContent).not.toContain('Secret')
  expect(input()).toBeNull()
  await toggle(0)
  expect(input().readOnly).toBe(true)
  expect(input().value).not.toMatch(/private|101|282|enabled|account/)
  expect(button('Download').disabled).toBe(true)
  await toggle(2)
  expect(button('Download').disabled).toBe(false)
  await toggle(1)
  expect(button('Download').disabled).toBe(true)
  const reviewed = input().value
  expect(reviewed).not.toMatch(/private|html|Secret/)
  expect(validateRulePack(reviewed).snippets[0].plain).toBe(snippet.plain)
  await toggle(2)
  await click('Download')
  const [blob, filename] = downloadBlob.mock.calls[0]
  expect(await blob.text()).toBe(reviewed)
  expect(blob.type).toBe('application/json')
  expect(filename).toMatch(/\.guvercin-pack\.json$/)
  expect(fetch).not.toHaveBeenCalled()
  isNativeDownloadAvailable.mockReturnValue(true)
  saveNativeDownload.mockRejectedValueOnce(new Error('private'))
  await click('Download')
  expect(saveNativeDownload).toHaveBeenCalledTimes(1)
  expect(downloadBlob).toHaveBeenCalledTimes(1)
  expect(alert().textContent).toBe('Download failed')
})

test('unsupported selections cannot fall back to raw export', async () => {
  await render(<RulePacksModal rules={[{ ...rule, actions: [{ type: 'delete' }] }]} />)
  await click('Export Pack')
  await toggle(0)
  expect(alert().textContent).toContain('Cannot export')
  expect(input()).toBeNull()
  expect(downloadBlob).not.toHaveBeenCalled()
})

test('uses theme pairs in light and dark, switching to safe tokens for a poor custom contrast', async () => {
  const root = document.documentElement
  await render(<RulePacksModal />)
  for (const theme of ['light', 'dark']) {
    const { vars } = JSON.parse(readFileSync('public/themes/builtin/' + theme + '.json', 'utf8'))
    await act(async () => {
      for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, value)
    })
    expect(dialog().hasAttribute('data-safe-colors')).toBe(false)
    await act(async () => root.style.setProperty('--c-text-1', vars['--c-surface-1']))
    expect(dialog().hasAttribute('data-safe-colors')).toBe(true)
  }
})
