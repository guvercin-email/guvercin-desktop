// @vitest-environment jsdom
import { act } from 'react'
import { beforeEach, expect, test, vi } from 'vitest'
import AttachmentsHub from '../components/AttachmentsHub.jsx'
import AttachmentPreviewModal from '../components/AttachmentPreviewModal.jsx'
import { apiFetch, downloadApiFile } from '../utils/api.js'
import { MAX_PREVIEW_BYTES, MAX_TEXT_BYTES } from '../utils/attachmentPreview.js'
import { createFocusTrap } from '../utils/focusTrap.js'
import { button, click, deferred, render } from './render.jsx'

vi.mock('react-i18next', () => {
  const t = (key) => key
  return { useTranslation: () => ({ t }) }
})
vi.mock('../utils/api.js', async (original) => ({ ...await original(), apiFetch: vi.fn(), downloadApiFile: vi.fn() }))

const file = {
  account_id: 1, mailbox: 'INBOX', uid: '15', uid_validity: 4, attachment_id: '15-0',
  content_type: 'text/plain', filename: 'message.txt', size_bytes: 70, category: 'documents',
}
const svg = { ...file, attachment_id: '15-1', filename: 'icon.svg', content_type: 'image/svg+xml' }
const pdf = { ...file, attachment_id: '15-2', filename: 'paper.pdf', content_type: 'application/pdf' }
const html = { ...file, attachment_id: '15-3', filename: 'site.html', content_type: 'text/html' }
const png = { ...file, attachment_id: '15-4', filename: 'pixel.png', content_type: 'image/png' }
const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
const modal = (attachment, props) => <AttachmentPreviewModal attachment={attachment} onClose={vi.fn()} {...props} />
const dialog = () => document.querySelector('dialog.attachment-preview')
const reply = (body, attachment) => new Response(body, { headers: { 'Content-Type': attachment.content_type } })
const key = (key, options) => act(async () => {
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, cancelable: true, bubbles: true, ...options }))
})

beforeEach(() => {
  vi.resetAllMocks()
  let id = 0
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:preview-' + ++id)
    static revokeObjectURL = vi.fn()
  })
})

test('the hub skips unsupported, oversize and unversioned parts, traps Tab and returns focus on Escape', async () => {
  const rows = [file, html, { ...png, uid_validity: null }, { ...pdf, size_bytes: MAX_PREVIEW_BYTES + 1 }]
  const text = '<script>alert(1)</script> ![tracker](https://example.org/pixel)'
  apiFetch.mockResolvedValueOnce(Response.json({ attachments: rows })).mockResolvedValueOnce(reply(text, file))
  await render(<AttachmentsHub accountId={1} />)
  expect(document.querySelectorAll('[aria-haspopup=dialog]')).toHaveLength(1)
  const parentEscape = vi.fn()
  const release = createFocusTrap(document.querySelector('.attachments-hub'), { onEscape: parentEscape })
  try {
    const trigger = button('Preview')
    await click('Preview')
    expect(document.activeElement).toBe(button('Close'))
    expect(dialog().querySelector('pre').textContent).toBe(text)
    expect(dialog().querySelector('img, a, script, iframe')).toBeNull()
    expect(apiFetch).toHaveBeenCalledTimes(2)
    expect(apiFetch.mock.lastCall[0]).toBe('/api/offline/1/local-content/15/attachments/15-0?mailbox=INBOX&uid_validity=4')
    await key('Tab', { shiftKey: true })
    expect(document.activeElement).toBe(dialog().querySelector('[role=region]'))
    await key('Tab')
    expect(document.activeElement).toBe(button('Close'))
    await key('Escape', { isComposing: true })
    expect(dialog()).toBeTruthy()
    await key('Escape')
    expect(dialog()).toBeNull()
    expect(parentEscape).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(trigger)
    expect(downloadApiFile).not.toHaveBeenCalled()
  } finally {
    release()
  }
})

test('SVG is displayed solely as an image, with fit, actual size and close cleanup', async () => {
  const source = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="2"/></svg>'
  apiFetch.mockResolvedValueOnce(Response.json({ attachments: [svg] })).mockResolvedValueOnce(reply(source, svg))
  await render(<AttachmentsHub accountId={1} />)
  await click('Preview')
  expect(dialog().querySelector('svg')).toBeNull()
  const image = dialog().querySelector('img')
  expect(image.getAttribute('src')).toBe('blob:preview-1')
  expect(URL.createObjectURL.mock.lastCall[0].type).toBe('image/svg+xml')
  expect(button('Fit').getAttribute('aria-pressed')).toBe('true')
  await click('100%')
  expect(button('100%').getAttribute('aria-pressed')).toBe('true')
  expect(image.className).toBe('')
  await click('Fit')
  expect(image.className).toContain('fit')
  await click('Close')
  expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:preview-1')
})

test.each([
  '<script>alert(1)</script>', '<image href="https://example.org/a"/>', '<path onload="bad()"/>',
  '<foreignObject/>', '<style>@import "https://example.org"</style>', '<path fill="url(https://example.org)"/>',
])('unsafe SVG is rejected before creating an object URL for %s', async (child) => {
  apiFetch.mockResolvedValueOnce(reply('<svg xmlns="http://www.w3.org/2000/svg">' + child + '</svg>', svg))
  await render(modal(svg))
  expect(dialog().textContent).toContain('Preview unavailable.')
  expect(URL.createObjectURL).not.toHaveBeenCalled()
  expect(apiFetch).toHaveBeenCalledTimes(1)
})

test('an unsupported file offers only an explicit download and does not load preview bytes', async () => {
  await render(modal(html))
  expect(dialog().textContent).toContain('Preview unavailable for this file type')
  expect(apiFetch).not.toHaveBeenCalled()
  await click('Download')
  expect(downloadApiFile).toHaveBeenCalledExactlyOnceWith(
    '/api/offline/1/local-content/15/attachments/15-3?mailbox=INBOX&uid_validity=4', 'site.html',
  )
})

test('text and CSV are inert and truncation is announced', async () => {
  const csv = { ...file, filename: 'a.csv', content_type: 'text/csv' }
  apiFetch.mockResolvedValueOnce(reply('a'.repeat(MAX_TEXT_BYTES + 1), file))
    .mockResolvedValueOnce(reply('Name,Value\n"<b>item</b>",=1+1', csv))
  await render(modal(file))
  expect(dialog().querySelector('pre').textContent.length).toBe(MAX_TEXT_BYTES)
  expect(dialog().querySelector('[role=status]').textContent).toMatch(/truncated/)
  await render(modal(csv))
  expect(dialog().querySelector('th').textContent).toBe('Name')
  expect(dialog().querySelector('td b')).toBeNull()
  expect(dialog().querySelector('td:last-child').textContent).toBe('=1+1')
  expect(dialog().querySelector('[role=status]')).toBeNull()
})

test('PDF gets an empty sandbox, blob source, no referrer and a persistent download fallback', async () => {
  apiFetch.mockResolvedValueOnce(reply('%PDF-1.4', pdf))
  await render(modal(pdf))
  const frame = dialog().querySelector('iframe')
  expect(frame.getAttribute('sandbox')).toBe('')
  expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer')
  expect(frame.getAttribute('src')).toBe('blob:preview-1')
  expect(frame.title).toBe(pdf.filename)
  expect(URL.createObjectURL.mock.lastCall[0].type).toBe('application/pdf')
  expect(button('Download').disabled).toBe(false)
  await act(async () => frame.dispatchEvent(new Event('error')))
  expect(dialog().querySelector('iframe')).toBeNull()
  expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:preview-1')
  expect(button('Download').disabled).toBe(false)
})

test('native PDF viewing unavailable skips loading and still offers Download', async () => {
  vi.stubGlobal('navigator', { pdfViewerEnabled: false })
  await render(modal(pdf))
  expect(apiFetch).not.toHaveBeenCalled()
  expect(dialog().querySelector('iframe')).toBeNull()
  expect(button('Download').disabled).toBe(false)
})

test('late PDF cannot replace PNG after navigating, and account changes revoke live URLs', async () => {
  const late = deferred()
  apiFetch.mockResolvedValueOnce(Response.json({ attachments: [pdf, html, png] }))
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(reply(Buffer.from(pixel, 'base64'), png))
    .mockResolvedValueOnce(Response.json({ attachments: [] }))
  await render(<AttachmentsHub accountId={1} />)
  await click('Preview')
  const { signal } = apiFetch.mock.lastCall[1]
  await key('ArrowRight')
  expect(signal.aborted).toBe(true)
  await act(async () => late.resolve(reply('%PDF-1.7', pdf)))
  expect(dialog().querySelector('iframe')).toBeNull()
  expect(dialog().querySelector('img').alt).toBe('pixel.png')
  expect(URL.createObjectURL).toHaveBeenCalledTimes(1)
  await render(<AttachmentsHub accountId={2} />)
  expect(dialog()).toBeNull()
  expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:preview-1')
})

test('generation changes discard the old blob and a cache miss never retries online', async () => {
  const open = vi.fn()
  const next = { ...png, uid_validity: 5 }
  apiFetch.mockResolvedValueOnce(reply(Buffer.from(pixel, 'base64'), png))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
  await render(modal(png))
  await render(modal(next, { onOpenMessage: open }))
  expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:preview-1')
  expect(apiFetch.mock.lastCall[0]).toMatch(/uid_validity=5$/)
  expect(dialog().querySelector('img')).toBeNull()
  expect(dialog().textContent).toContain('This attachment is not on this device.')
  await click('Open message')
  expect(open).toHaveBeenCalledExactlyOnceWith(next)
  expect(apiFetch).toHaveBeenCalledTimes(2)
})

test('poor and transparent custom theme pairs fall back locally and respond to theme changes', async () => {
  const root = document.documentElement
  const theme = (bg, text) => {
    root.style.setProperty('--c-surface-2', bg)
    root.style.setProperty('--c-text-1', text)
    root.style.setProperty('--c-button-inverse-bg', '#ffffff')
    root.style.setProperty('--c-button-inverse-text', '#161718')
  }
  try {
    theme('#ffffff', '#eeeeee')
    await render(modal(html))
    expect(dialog().dataset.contrast).toBe('inverse')
    await act(async () => theme('rgba(20,21,22,0.5)', '#ffffff'))
    expect(dialog().dataset.contrast).toBe('inverse')
    await act(async () => theme('#202225', '#f2f3f5'))
    expect(dialog().dataset.contrast).toBeUndefined()
    await act(async () => theme('#ffffff', '#161718'))
    expect(dialog().dataset.contrast).toBeUndefined()
  } finally {
    await act(async () => root.removeAttribute('style'))
  }
})
