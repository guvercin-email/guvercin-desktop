// @vitest-environment jsdom
import { act } from 'react'
import { beforeAll, expect, test, vi } from 'vitest'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import AttachmentHubDrawer from '../components/AttachmentHubDrawer.jsx'
import { changeValue, render } from './render.jsx'

const i18n = createInstance()
beforeAll(async () => {
  await i18n.init({
    lng: 'en',
    resources: { en: { translation: {} } },
    keySeparator: false,
    nsSeparator: false,
    interpolation: { escapeValue: false },
  })
})

const sampleMessages = [
  {
    id: 'msg-1',
    subject: 'Q1 Budget Invoice',
    sender: 'Alice <alice@example.org>',
    date: '2026-04-10T09:00:00Z',
    attachments: [
      { id: 'a1', filename: 'invoice.pdf', mimeType: 'application/pdf', sizeBytes: 1024 * 200, sha256: 'hash-inv' },
      { id: 'a-inline', filename: 'logo.png', mimeType: 'image/png', sizeBytes: 4096, isInline: true },
    ],
  },
  {
    id: 'msg-2',
    subject: 'Fwd: Q1 Budget Invoice',
    sender: 'Bob <bob@example.org>',
    date: '2026-04-12T15:30:00Z',
    attachments: [
      { id: 'a2', filename: 'invoice-copy.pdf', mimeType: 'application/pdf', sizeBytes: 1024 * 200, sha256: 'hash-inv' },
      { id: 'a3', filename: 'mockup.png', mimeType: 'image/png', sizeBytes: 1024 * 600 },
    ],
  },
  {
    id: 'msg-3',
    subject: 'Release Archive',
    sender: 'Carol <carol@example.org>',
    date: '2026-04-01T08:00:00Z',
    attachments: [
      { id: 'a4', filename: 'backup.tar.gz', mimeType: 'application/gzip', sizeBytes: 1024 * 1024 * 2 },
    ],
  },
]

function mount(props = {}) {
  return render(
    <I18nextProvider i18n={i18n}>
      <AttachmentHubDrawer open messages={sampleMessages} {...props} />
    </I18nextProvider>,
  )
}

function getRowFilenames() {
  return [...document.querySelectorAll('.ahd-row__filename')].map((el) => el.textContent.trim())
}

async function selectValue(selectEl, value) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(selectEl, value)
    selectEl.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

test('renders 100% locally with lowercase guvercin copy, storage breakdown bar, and indexed non-inline files', async () => {
  const fetchSpy = vi.fn()
  vi.stubGlobal('fetch', fetchSpy)

  await mount()

  const dialog = document.querySelector('[role="dialog"]')
  expect(dialog).not.toBeNull()
  expect(dialog.getAttribute('aria-modal')).toBe('true')
  expect(document.getElementById(dialog.getAttribute('aria-labelledby')).textContent).toBe('Attachment hub')
  expect(dialog.textContent).toContain('100% local index on this device — guvercin')
  expect(dialog.textContent).not.toMatch(/Guvercin|Güvercin/)

  // Inline logo.png is excluded -> 4 files total
  expect(getRowFilenames()).toEqual([
    'invoice-copy.pdf',
    'mockup.png',
    'invoice.pdf',
    'backup.tar.gz',
  ])
  expect(dialog.textContent).toContain('4 files')

  // Storage breakdown bar renders segments for archive, image, pdf
  const segments = dialog.querySelectorAll('.ahd-storage__segment')
  expect(segments).toHaveLength(3)
  const legendText = dialog.querySelector('.ahd-storage__legend').textContent
  expect(legendText).toContain('Archives')
  expect(legendText).toContain('Images')
  expect(legendText).toContain('PDF')

  // Zero network or storage side effects
  expect(fetchSpy).not.toHaveBeenCalled()
  expect(localStorage.length).toBe(0)
  expect(sessionStorage.length).toBe(0)
})

test('supports search bar filtering and clearing', async () => {
  await mount()
  const searchInput = document.querySelector('input[type="search"]')
  expect(searchInput).not.toBeNull()

  await act(async () => changeValue(searchInput, 'carol'))
  expect(getRowFilenames()).toEqual(['backup.tar.gz'])
  expect(document.querySelector('.ahd-status-bar').textContent).toContain('Showing 1 of 4 attachments')

  // Clear button restores full list
  const clearBtn = document.querySelector('button[aria-label="Clear search"]')
  await act(async () => clearBtn.click())
  expect(getRowFilenames()).toHaveLength(4)
})

test('supports category filter pills with aria-pressed state', async () => {
  await mount()

  const pdfPill = document.querySelector('button[data-category="pdf"]')
  expect(pdfPill.getAttribute('aria-pressed')).toBe('false')
  await act(async () => pdfPill.click())
  expect(pdfPill.getAttribute('aria-pressed')).toBe('true')
  expect(getRowFilenames()).toEqual(['invoice-copy.pdf', 'invoice.pdf'])

  const codePill = document.querySelector('button[data-category="code"]')
  await act(async () => codePill.click())
  expect(getRowFilenames()).toEqual([])
  expect(document.querySelector('.ahd-empty').textContent).toContain('No matching attachments')

  // Reset filters returns all rows
  const resetBtn = document.querySelector('.ahd-empty__action')
  await act(async () => resetBtn.click())
  expect(getRowFilenames()).toHaveLength(4)
})

test('supports sort dropdown for date_desc, date_asc, size_desc, and name_asc', async () => {
  await mount()
  const sortSelect = document.querySelector('select.ahd-sort')
  expect(sortSelect.value).toBe('date_desc')

  await selectValue(sortSelect, 'date_asc')
  expect(getRowFilenames()).toEqual([
    'backup.tar.gz',
    'invoice.pdf',
    'invoice-copy.pdf',
    'mockup.png',
  ])

  await selectValue(sortSelect, 'size_desc')
  expect(getRowFilenames()).toEqual([
    'backup.tar.gz',
    'mockup.png',
    'invoice-copy.pdf',
    'invoice.pdf',
  ])

  await selectValue(sortSelect, 'name_asc')
  expect(getRowFilenames()).toEqual([
    'backup.tar.gz',
    'invoice-copy.pdf',
    'invoice.pdf',
    'mockup.png',
  ])
})

test('duplicates-only toggle filters duplicates and displays reclaimable space badge', async () => {
  await mount()

  const badge = document.querySelector('[data-testid="reclaimable-badge"]')
  expect(badge.textContent).toContain('1 dup · 200 KB reclaimable')

  const dupToggle = document.querySelector('.ahd-dup-toggle')
  expect(dupToggle.getAttribute('aria-pressed')).toBe('false')

  await act(async () => dupToggle.click())
  expect(dupToggle.getAttribute('aria-pressed')).toBe('true')
  expect(getRowFilenames()).toEqual(['invoice-copy.pdf', 'invoice.pdf'])

  const rowDupBadges = [...document.querySelectorAll('.ahd-row__dup-badge')]
  expect(rowDupBadges).toHaveLength(2)
  expect(rowDupBadges[0].textContent).toBe('Duplicate ×2')
})

test('invokes Preview, Open message, and Download callbacks with the exact item', async () => {
  const onPreview = vi.fn()
  const onOpenMessage = vi.fn()
  const onDownload = vi.fn()

  await mount({ onPreview, onOpenMessage, onDownload })

  const previewBtn = document.querySelector('button[aria-label="Preview mockup.png"]')
  const openBtn = document.querySelector('button[aria-label="Open message for mockup.png"]')
  const downloadBtn = document.querySelector('button[aria-label="Download mockup.png"]')

  await act(async () => previewBtn.click())
  await act(async () => openBtn.click())
  await act(async () => downloadBtn.click())

  expect(onPreview).toHaveBeenCalledTimes(1)
  expect(onPreview.mock.calls[0][0]).toMatchObject({
    messageId: 'msg-2',
    filename: 'mockup.png',
    category: 'image',
  })
  expect(onOpenMessage).toHaveBeenCalledTimes(1)
  expect(onOpenMessage.mock.calls[0][0].messageId).toBe('msg-2')
  expect(onDownload).toHaveBeenCalledTimes(1)
  expect(onDownload.mock.calls[0][0].filename).toBe('mockup.png')
})

test('handles empty state, closed state, close button, backdrop click, and Escape key', async () => {
  const onClose = vi.fn()

  await mount({ open: false, onClose })
  expect(document.querySelector('[role="dialog"]')).toBeNull()

  await mount({ open: true, messages: [], onClose })
  expect(document.querySelector('.ahd-empty').textContent).toContain('No attachments indexed yet.')
  expect(document.querySelector('.ahd-empty').textContent).toContain('guvercin')

  const closeBtn = document.querySelector('button[aria-label="Close attachment hub"]')
  await act(async () => closeBtn.click())
  expect(onClose).toHaveBeenCalledTimes(1)

  const backdrop = document.querySelector('.ahd-backdrop')
  await act(async () => backdrop.click())
  expect(onClose).toHaveBeenCalledTimes(2)

  await act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  })
  expect(onClose).toHaveBeenCalledTimes(3)
})
