// @vitest-environment jsdom
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import ExternalLinkPrompt from '../components/ExternalLinkPrompt.jsx'
import { notify } from '../utils/notify.js'
import { button, click, render } from './render.jsx'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key) => key }) }))

const peekLabel = 'Quick peek (private window)'
const url = 'https://example.com/article'

function desktop() {
  const invoke = vi.fn().mockResolvedValue(null)
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke })
  return invoke
}

test('private preview is a secondary desktop action on eligible links only', async () => {
  const prompt = (value) => <ExternalLinkPrompt open url={value} />
  await render(prompt(url))
  expect(document.body.textContent).not.toContain(peekLabel)
  expect(button('Open link')).toBeDefined()
  const invoke = desktop()
  for (const value of ['mailto:a@example.com', 'tel:1', 'file:///tmp/a', 'http://127.1', 'http://[::1]']) {
    await render(prompt(value))
    expect(document.body.textContent).not.toContain(peekLabel)
  }
  await render(prompt(url))
  const peek = button(peekLabel)
  expect(peek.type).toBe('button')
  expect(peek.classList.contains('elp-btn-primary')).toBe(false)
  expect(button('Open link').classList.contains('elp-btn-primary')).toBe(true)
  peek.focus()
  expect(document.activeElement).toBe(peek)
  expect(invoke).not.toHaveBeenCalled()
})

test.each([0, 1])('peek uses the displayed URL and ignores remember choice %i', async (index) => {
  const invoke = desktop()
  const onCancel = vi.fn()
  const onSelect = vi.fn()
  const source = url + '?utm_medium=email&id=%2f&mkt_tok=secret#part'
  await render(<ExternalLinkPrompt open url={source} onCancel={onCancel} onSelect={onSelect} />)
  await act(async () => document.querySelectorAll('input[type=checkbox]')[index].click())
  await click(peekLabel)
  expect(onCancel).toHaveBeenCalledTimes(1)
  expect(onSelect).not.toHaveBeenCalled()
  expect(invoke).toHaveBeenCalledTimes(1)
  const [command, args] = invoke.mock.calls[0]
  expect(command).toBe('open_ephemeral_peek_window')
  expect(args.url).toBe(url + '?id=%2f#part')
  expect(args.url).toBe(document.querySelector('.elp-url').title)
})

test('peek respects the signed-link preservation notice', async () => {
  const invoke = desktop()
  const signed = url + '?sig=abc%2B&utm_source=required'
  await render(<ExternalLinkPrompt open url={signed} />)
  await click(peekLabel)
  expect(invoke.mock.calls[0][1]).toEqual({ url: signed })
})

test('desktop denial reports a generic error without falling back or exposing link details', async () => {
  desktop().mockRejectedValueOnce(new Error('private details'))
  const open = vi.spyOn(window, 'open').mockImplementation(() => null)
  const error = vi.spyOn(notify, 'error').mockImplementation(() => {})
  await render(<ExternalLinkPrompt open url={url} />)
  await click(peekLabel)
  expect(error).toHaveBeenCalledExactlyOnceWith('Could not open the private preview.')
  expect(open).not.toHaveBeenCalled()
})

test('regular Open link and Copy still pass their preferences to the host', async () => {
  const invoke = desktop()
  const onSelect = vi.fn()
  await render(<ExternalLinkPrompt open url={url} onSelect={onSelect} />)
  await act(async () => document.querySelector('input[type=checkbox]').click())
  await click('Open link')
  await click('Copy')
  expect(onSelect.mock.calls).toEqual([['open', true, false], ['copy', true, false]])
  expect(invoke).not.toHaveBeenCalled()
})
