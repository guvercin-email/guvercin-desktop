// @vitest-environment jsdom
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import { render, click } from '../../__tests__/render.jsx'
import { downloadBlob } from '../../utils/api.js'
import MailPrintPreviewModal from '../MailPrintPreviewModal.jsx'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: key => key }) }))
vi.mock('../../utils/api.js', () => ({ downloadBlob: vi.fn() }))

const messages = [{
  subject: 'Sample', from: 'sender', bcc: 'hidden-address', privateNotes: 'secret',
  attachments: ['invoice'], html_body: '<script>bad()</script><img src="https://example.org/photo">',
}]
const preview = () => document.querySelector('dialog iframe')
const toggle = title => act(async () => {
  const label = [...document.querySelectorAll('label')].find(node => node.textContent.startsWith(title))
  label.querySelector('input').click()
})

test('names dialog, handles Escape and restores focus', async () => {
  const opener = document.body.appendChild(document.createElement('button'))
  opener.focus()
  const onClose = vi.fn()
  await render(<MailPrintPreviewModal messages={messages} onClose={onClose} />)
  const dialog = document.querySelector('[role="dialog"][aria-modal="true"]')
  expect(document.getElementById(dialog.getAttribute('aria-labelledby')).textContent).toBe('Print preview')
  expect(dialog.contains(document.activeElement)).toBe(true)
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  expect(onClose).toHaveBeenCalledOnce()
  await render(<MailPrintPreviewModal open={false} />)
  expect(document.activeElement).toBe(opener)
})

test('updates sandboxed preview and resets opt-ins on reopen', async () => {
  const modal = <MailPrintPreviewModal messages={messages} />
  await render(modal)
  expect(preview().getAttribute('sandbox')).toBe('')
  expect(preview().srcdoc).toMatch(/sender[\s\S]*invoice/)
  expect(preview().srcdoc).not.toMatch(/secret|hidden-address|example.org|<script/)
  expect(document.querySelector('output').textContent).toContain('1')
  expect(document.querySelector('small').textContent).toContain('Privacy risk')
  await toggle('Include headers')
  await toggle('Include attachment list')
  await toggle('Include private notes')
  await toggle('Compact layout')
  await toggle('Allow remote images')
  expect(preview().srcdoc).not.toMatch(/sender|invoice|hidden-address|<script/)
  expect(preview().srcdoc).toMatch(/class="compact"[\s\S]*example.org[\s\S]*secret/)
  await render(null)
  await render(modal)
  expect(preview().srcdoc).not.toMatch(/secret|example.org/)
})

test('downloads and prints the current sanitized document', async () => {
  await render(<MailPrintPreviewModal messages={messages} />)
  await click('Download HTML')
  const [blob, filename] = downloadBlob.mock.calls[0]
  expect(filename).toBe('guvercin.html')
  expect(await blob.text()).toBe(preview().srcdoc)
  const print = vi.fn()
  const append = vi.spyOn(document.body, 'append').mockImplementation(() => {})
  await click('Print / Save as PDF')
  const [frame] = append.mock.calls[0]
  expect(frame.srcdoc).toBe(preview().srcdoc)
  expect(frame.getAttribute('sandbox')).not.toContain('allow-scripts')
  const target = new EventTarget()
  target.print = print
  Object.defineProperty(frame, 'contentWindow', { value: target })
  frame.dispatchEvent(new Event('load'))
  expect(print).toHaveBeenCalledOnce()
})
