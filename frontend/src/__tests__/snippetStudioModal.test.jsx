// @vitest-environment jsdom
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import SnippetStudioModal from '../components/SnippetStudioModal.jsx'
import { loadSnippets } from '../utils/snippetExpander.js'
import { button, changeValue, click, render } from './render.jsx'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key, values) => (
      values
        ? key.replace(/\{\{(\w+)\}\}/g, (_, name) => String(values[name] ?? ''))
        : key
    ),
    i18n: { language: 'en' },
  }),
}))

const fixedNow = new Date(2027, 0, 2, 10, 0, 0)
const dialog = () => document.querySelector('[role="dialog"]')
const inputByLabel = (labelText) => {
  const label = [...document.querySelectorAll('label')].find((el) => el.textContent.trim().startsWith(labelText))
  if (!label) throw new Error(`Missing label: ${labelText}`)
  if (label.htmlFor) return document.getElementById(label.htmlFor)
  return label.querySelector('input, textarea')
}
const setField = (element, value) => act(async () => changeValue(element, value))
const press = (key, options = {}) => act(async () => {
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }))
})

test('accessible dialog attributes, lowercase guvercin copy, Escape close, focus restore, and zero network', async () => {
  const fetchSpy = vi.fn()
  vi.stubGlobal('fetch', fetchSpy)
  const opener = document.createElement('button')
  opener.textContent = 'Open Studio'
  document.body.append(opener)
  opener.focus()

  const onClose = vi.fn()
  const globalKeySpy = vi.fn()
  window.addEventListener('keydown', globalKeySpy)

  try {
    await render(<SnippetStudioModal open accountId="acc-1" now={fixedNow} onClose={onClose} />)
    const modal = dialog()
    expect(modal).not.toBeNull()
    expect(modal.getAttribute('aria-modal')).toBe('true')
    expect(document.getElementById(modal.getAttribute('aria-labelledby')).textContent).toBe('Snippet Studio')
    const subtitle = document.getElementById(modal.getAttribute('aria-describedby')).textContent
    expect(subtitle).toContain('guvercin')
    expect(subtitle).not.toMatch(/Guvercin|Güvercin/)

    await press('k')
    expect(globalKeySpy).not.toHaveBeenCalled()

    await press('Escape')
    expect(onClose).toHaveBeenCalledTimes(1)

    await render(<SnippetStudioModal open={false} accountId="acc-1" onClose={onClose} />)
    expect(dialog()).toBeNull()
    expect(document.activeElement).toBe(opener)
    expect(fetchSpy).not.toHaveBeenCalled()
  } finally {
    window.removeEventListener('keydown', globalKeySpy)
  }
})

test('create snippet with validation, variable insert chips, tags, and live expansion preview', async () => {
  const onSnippetsChange = vi.fn()
  await render(
    <SnippetStudioModal
      open
      accountId="acc-2"
      now={fixedNow}
      onSnippetsChange={onSnippetsChange}
    />,
  )

  await click('New snippet')

  const shortcutInput = inputByLabel('Slash shortcut')
  const titleInput = inputByLabel('Title')
  const tagsInput = inputByLabel('Tags (comma-separated)')
  const bodyInput = inputByLabel('Snippet body')

  expect(button('Create snippet').disabled).toBe(true)

  // Invalid shortcut (uppercase / duplicate / too short) shows alert and disables submit
  await setField(shortcutInput, 'BadShortcut')
  expect(shortcutInput.getAttribute('aria-invalid')).toBe('true')
  expect(document.querySelector('[role="alert"]').textContent).toContain('lowercase')
  expect(button('Create snippet').disabled).toBe(true)

  await setField(shortcutInput, 'intro')
  expect(document.querySelector('[role="alert"]').textContent).toContain('already exists')

  await setField(shortcutInput, 'a')
  expect(document.querySelector('[role="alert"]').textContent).toContain('at least 2')

  await setField(shortcutInput, 'status-check')
  expect(shortcutInput.getAttribute('aria-invalid')).toBe('false')
  await setField(titleInput, 'Weekly status')
  await setField(tagsInput, 'Team, Weekly, team')
  await setField(bodyInput, 'Hi ')

  // Insert variable chips into snippet body
  await click('{{recipientFirstName}}')
  await setField(bodyInput, `${bodyInput.value}, update for `)
  await click('{{today}}')
  await setField(bodyInput, `${bodyInput.value} / `)
  await click('{{tomorrow}}')
  await setField(bodyInput, `${bodyInput.value}: `)
  await click('{{cursor}}')
  await setField(bodyInput, `${bodyInput.value} — `)
  await click('{{senderName}}')

  const preview = document.querySelector('[data-testid="snippet-live-preview"]')
  expect(preview.textContent).toContain('Hi Ada, update for 2027-01-02 / 2027-01-03: | — Deniz')
  expect(preview.querySelector('.snippet-studio__caret')).not.toBeNull()

  // Changing sample context updates live preview immediately
  const recipientField = inputByLabel('Recipient first name')
  await setField(recipientField, 'Leyla')
  expect(preview.textContent).toContain('Hi Leyla, update for 2027-01-02 / 2027-01-03: | — Deniz')

  expect(button('Create snippet').disabled).toBe(false)
  await click('Create snippet')

  expect(onSnippetsChange).toHaveBeenCalledTimes(1)
  const saved = loadSnippets('acc-2')
  const created = saved.find((item) => item.shortcut === 'status-check')
  expect(created).toBeDefined()
  expect(created.title).toBe('Weekly status')
  expect(created.tags).toEqual(['team', 'weekly'])
  expect(document.querySelector('[role="status"]').textContent).toContain('/status-check')
})

test('edit, duplicate, filter by tag/search, and delete snippets cleanly', async () => {
  const onInsertSnippet = vi.fn()
  await render(
    <SnippetStudioModal
      open
      accountId="acc-3"
      now={fixedNow}
      onInsertSnippet={onInsertSnippet}
    />,
  )

  // Edit initial selected snippet (/intro)
  const titleInput = inputByLabel('Title')
  await setField(titleInput, 'Updated intro')
  await click('Save changes')
  expect(loadSnippets('acc-3').find((item) => item.shortcut === 'intro').title).toBe('Updated intro')

  // Insert into compose callback
  await click('Insert into compose')
  expect(onInsertSnippet).toHaveBeenCalledTimes(1)
  expect(onInsertSnippet.mock.calls[0][0].shortcut).toBe('intro')
  expect(onInsertSnippet.mock.calls[0][0].expanded.text).toContain('Hi Ada')

  // Duplicate /intro -> /intro-copy
  const duplicateBtn = document.querySelector('[aria-label="Duplicate /intro"]')
  await act(async () => duplicateBtn.click())
  expect(loadSnippets('acc-3').some((item) => item.shortcut === 'intro-copy')).toBe(true)

  // Filter by tag
  await click('#reply')
  const tagItems = [...document.querySelectorAll('.snippet-studio__shortcut')].map((el) => el.textContent)
  expect(tagItems).toEqual(['/thanks'])
  await click('All (4)')

  // Filter by search input
  const searchInput = inputByLabel('Search snippets')
  await setField(searchInput, 'intro-copy')
  expect([...document.querySelectorAll('.snippet-studio__shortcut')].map((el) => el.textContent)).toEqual(['/intro-copy'])
  await setField(searchInput, '')

  // Delete with cancel then confirm
  const deleteBtn = document.querySelector('[aria-label="Delete /intro-copy"]')
  await act(async () => deleteBtn.click())
  await click('Cancel')
  expect(loadSnippets('acc-3').some((item) => item.shortcut === 'intro-copy')).toBe(true)

  await act(async () => document.querySelector('[aria-label="Delete /intro-copy"]').click())
  await click('Confirm delete')
  expect(loadSnippets('acc-3').some((item) => item.shortcut === 'intro-copy')).toBe(false)
})

test('local JSON export and import (merge, replace, and invalid JSON handling)', async () => {
  await render(<SnippetStudioModal open accountId="acc-4" now={fixedNow} />)

  await click('Import / Export')

  const exportArea = inputByLabel('Export JSON preview')
  const exported = JSON.parse(exportArea.value)
  expect(exported.app).toBe('guvercin')
  expect(exported.snippets.length).toBe(3)

  const importArea = inputByLabel('Or paste snippets JSON')

  // Invalid JSON displays alert
  await setField(importArea, '{not valid json')
  await click('Import snippets')
  expect(document.querySelector('[role="alert"]').textContent).toContain('Invalid JSON')

  // Merge valid JSON with one duplicate and one new snippet
  await setField(importArea, JSON.stringify({
    app: 'guvercin',
    version: 1,
    snippets: [
      { shortcut: 'intro', title: 'Dup', body: 'Skip me' },
      { shortcut: 'ooo', title: 'Out of office', body: 'Back on {{tomorrow}}.', tags: ['vacation'] },
    ],
  }))
  await click('Import snippets')
  expect(loadSnippets('acc-4').map((item) => item.shortcut)).toContain('ooo')
  expect(loadSnippets('acc-4')).toHaveLength(4)
  expect(document.querySelector('[role="status"]').textContent).toContain('Imported 1 snippets (1 skipped).')

  // Replace mode replaces entire library
  await click('Import / Export')
  const replaceRadio = document.querySelector('input[type="radio"][value="replace"]')
  await act(async () => replaceRadio.click())
  const importAreaAgain = inputByLabel('Or paste snippets JSON')
  await setField(importAreaAgain, JSON.stringify([
    { shortcut: 'solo', title: 'Solo macro', body: 'Only one {{cursor}}' },
  ]))
  await click('Import snippets')
  expect(loadSnippets('acc-4').map((item) => item.shortcut)).toEqual(['solo'])
})
