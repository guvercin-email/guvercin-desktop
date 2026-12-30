// @vitest-environment jsdom
import { act } from 'react'
import { afterAll, afterEach, beforeEach, expect, test, vi } from 'vitest'
import ThemeStudioModal from '../components/ThemeStudioModal.jsx'
import { downloadBlob, isNativeDownloadAvailable, saveNativeDownload } from '../utils/api.js'
import { buildTheme, exportThemeJson } from '../utils/themeStudio.js'
import { button, changeValue, click, deferred, render } from './render.jsx'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key, vars) => key.replace(/{{(\w+)}}/g, (_, name) => vars[name]),
  }),
}))

vi.mock('../utils/api.js', () => ({
  downloadBlob: vi.fn(), isNativeDownloadAvailable: vi.fn(), saveNativeDownload: vi.fn(),
}))

const dialog = () => document.querySelector('dialog')
const preview = () => dialog().querySelector('section')
const hex = name => dialog().querySelector(`input[aria-label="${name} HEX"]`)
const picker = name => dialog().querySelector(`input[aria-label="${name}"]`)
const nameInput = () => dialog().querySelector('input[dir="auto"]')
const rows = () => [...dialog().querySelectorAll('tbody tr')]
const change = (field, value) => act(async () => changeValue(field, value))
const press = (key, options = {}) => act(async () => {
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
    key, bubbles: true, cancelable: true, ...options,
  }))
})

async function loadFile(json) {
  const input = dialog().querySelector('input[type="file"]')
  const file = new File([json], 'theme.json', { type: 'application/json' })
  Object.defineProperty(input, 'files', { configurable: true, value: [file] })
  await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })))
}

beforeEach(() => {
  vi.resetAllMocks()
  // jsdom has the dialog element but no top layer.
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () { this.open = false }
})

afterAll(() => {
  delete HTMLDialogElement.prototype.showModal
  delete HTMLDialogElement.prototype.close
})

afterEach(() => {
  document.documentElement.removeAttribute('style')
  document.documentElement.removeAttribute('dir')
  delete document.documentElement.dataset.themeBase
})

test('opens a named dialog with six paired controls, isolated colors and live AA results', async () => {
  document.documentElement.dir = 'rtl'
  document.documentElement.style.setProperty('--c-primary', '#abcdef')
  await render(<ThemeStudioModal onApply={vi.fn()} onClose={vi.fn()} />)
  expect(dialog().open).toBe(true)
  expect(document.getElementById(dialog().getAttribute('aria-labelledby')).textContent).toBe('Theme studio')
  expect(dialog().querySelectorAll('input[type="color"]')).toHaveLength(6)
  for (const title of ['Background', 'Surface', 'Primary accent', 'Primary text', 'Muted text', 'Border']) {
    expect(hex(title).dir).toBe('ltr')
    expect(hex(title).labels[0].textContent).toBe(title)
    expect(picker(title).value).toBe(hex(title).value)
  }
  expect(rows()).toHaveLength(5)
  expect(rows().every(row => row.lastChild.textContent === 'Pass')).toBe(true)
  expect(rows()[1].cells[1].textContent).toBe('7.59:1')
  expect(rows()[3].cells[2].textContent).toBe('3:1')
  expect(dialog().querySelector('[role="status"]').textContent).toContain('5 of 5')
  await change(picker('Primary accent'), '#223344')
  expect(hex('Primary accent').value).toBe('#223344')
  expect(preview().style.getPropertyValue('--c-primary')).toBe('#223344')
  expect(preview().style.getPropertyValue('--c-primary-contrast')).toBe('#ffffff')
  expect(document.documentElement.style.getPropertyValue('--c-primary')).toBe('#abcdef')
  expect(dialog().style.length).toBe(0)
})

test('near misses block both actions and link to the field until repaired', async () => {
  const onApply = vi.fn()
  await render(<ThemeStudioModal onApply={onApply} onClose={vi.fn()} />)
  await change(hex('Background'), '#ffffff')
  await change(hex('Muted text'), '#707972')
  expect(rows()[1].cells[1].textContent).toBe('<4.50:1')
  expect(rows()[1].lastChild.textContent).toBe('Fail')
  expect(dialog().querySelector('[role="status"]').textContent).toContain('4 of 5')
  expect(button('Apply').disabled).toBe(true)
  expect(button('Export JSON').disabled).toBe(true)
  await click('Apply')
  await click('Export JSON')
  expect(onApply).not.toHaveBeenCalled()
  expect(downloadBlob).not.toHaveBeenCalled()
  await click('Muted text on background')
  expect(document.activeElement).toBe(hex('Muted text'))
  await change(hex('Muted text'), '#70787c')
  expect(picker('Muted text').value).toBe('#70787c')
  expect(button('Export JSON').disabled).toBe(false)
  expect(button('Apply').disabled).toBe(false)
})

test('invalid edits stay out of the preview, and names and base brightness gate actions', async () => {
  await render(<ThemeStudioModal onApply={vi.fn()} onClose={vi.fn()} />)
  const before = preview().style.cssText
  for (const value of ['#ff', 'url(x)', '#ff000080', '#abcdef; color:red']) {
    await change(hex('Background'), value)
    expect(hex('Background').getAttribute('aria-invalid')).toBe('true')
    expect(preview().style.cssText).toBe(before)
    expect(button('Apply').disabled).toBe(true)
    expect(button('Export JSON').disabled).toBe(true)
  }
  await change(hex('Background'), '#000000')
  expect(dialog().querySelector('[role="status"]').textContent).toContain('base theme')
  await change(hex('Background'), '#ffffff')
  await change(nameInput(), '   ')
  expect(nameInput().getAttribute('aria-invalid')).toBe('true')
  expect(button('Apply').disabled).toBe(true)
  await change(nameInput(), 'Paper')
  expect(button('Apply').disabled).toBe(false)
})

test('base switch, reset, undo and redo update the draft and preserve native text undo', async () => {
  document.documentElement.dataset.themeBase = 'dark'
  await render(<ThemeStudioModal onApply={vi.fn()} onClose={vi.fn()} />)
  expect(hex('Background').value).toBe('#141517')
  await act(async () => dialog().querySelector('[value="light"]').click())
  expect(hex('Background').value).toBe('#f4f4f2')
  await change(hex('Border'), '#234567')
  hex('Border').focus()
  await press('z', { ctrlKey: true })
  expect(hex('Border').value).toBe('#234567')
  await click('Reset')
  expect(hex('Border').value).not.toBe('#234567')
  await click('Undo')
  expect(hex('Border').value).toBe('#234567')
  picker('Border').focus()
  await press('z', { shiftKey: true, metaKey: true })
  expect(hex('Border').value).not.toBe('#234567')
  await press('z', { ctrlKey: true })
  expect(hex('Border').value).toBe('#234567')
})

test('Tab wraps, app shortcuts stay out, Escape and Cancel discard drafts and restore focus', async () => {
  const opener = document.createElement('button')
  document.body.append(opener)
  opener.focus()
  const onClose = vi.fn()
  const onApply = vi.fn()
  const studio = open => <ThemeStudioModal open={open} onClose={onClose} onApply={onApply} />
  await render(studio(true))
  const first = document.activeElement
  expect(dialog().contains(first)).toBe(true)
  await press('Tab', { shiftKey: true })
  expect(document.activeElement).toBe(button('Apply'))
  await press('Tab')
  expect(document.activeElement).toBe(first)
  await change(hex('Background'), '#ffffff')
  const shortcut = vi.fn()
  window.addEventListener('keydown', shortcut)
  try {
    await press('k', { metaKey: true })
    expect(shortcut).not.toHaveBeenCalled()
  } finally {
    window.removeEventListener('keydown', shortcut)
  }
  await press('Escape', { isComposing: true })
  expect(onClose).not.toHaveBeenCalled()
  await press('Escape')
  expect(onClose).toHaveBeenCalledTimes(1)
  await render(studio(false))
  expect(dialog()).toBeNull()
  expect(document.activeElement).toBe(opener)
  await render(studio(true))
  expect(hex('Background').value).toBe('#f4f4f2')
  await change(hex('Surface'), '#eeeeee')
  await click('Cancel')
  expect(onClose).toHaveBeenCalledTimes(2)
  expect(onApply).not.toHaveBeenCalled()
  expect(document.documentElement.style.length).toBe(0)
  expect(localStorage.length).toBe(0)
})

test('import validates before preview, preserves metadata and waits for explicit Apply', async () => {
  const onApply = vi.fn()
  const onClose = vi.fn()
  await render(<ThemeStudioModal onApply={onApply} onClose={onClose} />)
  const theme = buildTheme({ base: 'dark', label: 'Night' })
  theme.name = 'midnight'
  theme.vars['--c-primary-soft'] = '#123456ab'
  await loadFile(JSON.stringify({ ...theme, vars: { '--c-bg': 'var(--c-primary)' } }))
  expect(dialog().querySelector('[role="alert"]').textContent).toContain('invalid')
  expect(hex('Background').value).toBe('#f4f4f2')
  await loadFile(exportThemeJson(theme))
  expect(dialog().querySelector('[role="alert"]')).toBeNull()
  expect(nameInput().value).toBe('Night')
  expect(dialog().querySelector('[value="dark"]').checked).toBe(true)
  expect(preview().style.getPropertyValue('--c-bg')).toBe('#141517')
  expect(localStorage.length).toBe(0)
  expect(onApply).not.toHaveBeenCalled()
  await change(hex('Border'), '#665544')
  await click('Apply')
  expect(onApply).toHaveBeenCalledWith({ ...theme, vars: { ...theme.vars, '--c-border-1': '#665544' } })
  expect(onClose).toHaveBeenCalledTimes(1)
})

test.each([false, true])('exports only the current v2 JSON without applying (desktop %s)', async native => {
  isNativeDownloadAvailable.mockReturnValue(native)
  const onApply = vi.fn()
  const onClose = vi.fn()
  await render(<ThemeStudioModal initialBase="dark" onApply={onApply} onClose={onClose} />)
  await change(nameInput(), 'Deep Blue')
  await click('Export JSON')
  const save = native ? saveNativeDownload : downloadBlob
  expect(save).toHaveBeenCalledTimes(1)
  expect(native ? downloadBlob : saveNativeDownload).not.toHaveBeenCalled()
  const [blob, filename] = save.mock.calls[0]
  expect(filename).toBe('deep-blue.guvercin-theme.json')
  expect(blob.type).toBe('application/json')
  expect(JSON.parse(await blob.text())).toEqual(buildTheme({ base: 'dark', label: 'Deep Blue' }))
  expect(onClose).not.toHaveBeenCalled()
  expect(onApply).not.toHaveBeenCalled()
})

test('a pending apply cannot be submitted twice and rejection keeps edits for retry', async () => {
  const task = deferred()
  const onApply = vi.fn().mockReturnValueOnce(task.promise)
  const onClose = vi.fn()
  await render(<ThemeStudioModal onApply={onApply} onClose={onClose} />)
  await change(nameInput(), 'Ocean')
  await click('Apply')
  await click('Apply')
  await press('Escape')
  expect(onApply).toHaveBeenCalledTimes(1)
  expect(onClose).not.toHaveBeenCalled()
  await act(async () => task.resolve(Promise.reject(new Error('save failed'))))
  expect(dialog().querySelector('[role="alert"]').textContent).toContain('Could not apply')
  expect(nameInput().value).toBe('Ocean')
  await click('Apply')
  expect(onClose).toHaveBeenCalledTimes(1)
})
