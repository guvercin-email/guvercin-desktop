// @vitest-environment jsdom
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import ContactMergeModal from '../components/ContactMergeModal.jsx'
import { button, click, deferred, render } from './render.jsx'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key) => key }) }))

const contacts = [
  { id: 1, card: {
    displayName: 'Ada Kay', emails: [{ value: 'a@example.org' }],
    categories: ['Design'], personal: { notes: 'First note' },
  } },
  { id: 2, card: {
    displayName: 'Ada B.', emails: [{ value: 'A@example.org' }, { value: 'b@example.org' }],
    phones: [{ value: '+1 234', label: 'mobile' }], addresses: [{ street: '1 Main', city: 'York' }],
    im: [{ value: '@ada' }], personal: { notes: 'Second note' }, categories: ['Book club'],
    isFavorite: true, photo: 'https://example.org/photo.jpg',
  } },
  { id: 3, card: { displayName: 'Ece', phones: [{ value: '(212) 555' }] } },
  { id: 4, card: { displayName: 'Ece K.', phones: [{ value: '212555' }] } },
  { id: 5, card: { name: { first: 'Işıl', last: 'Çelik' } } },
  { id: 6, card: { displayName: 'Isil Celik' } },
]

const groups = () => [...document.querySelectorAll('article')]
const preview = () => groups()[0].querySelector('section')
const key = (name, init = {}) => act(async () => {
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
    key: name, bubbles: true, cancelable: true, ...init,
  }))
})

test('renders every match reason, both originals and the combined card without fetching photos', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  await render(<ContactMergeModal contacts={contacts} />)
  const dialog = document.querySelector('[role="dialog"]')
  expect(dialog.getAttribute('aria-modal')).toBe('true')
  expect(document.getElementById(dialog.getAttribute('aria-labelledby')).textContent).toBe('Duplicate contacts')
  expect(groups()).toHaveLength(3)
  expect(groups().map((group) => group.querySelector('h3 + span').textContent))
    .toEqual(['Same email', 'Same phone', 'Same name'])
  expect(groups()[0].querySelectorAll('input[type="radio"]')).toHaveLength(2)
  expect([...preview().querySelectorAll('dd')].map((dd) => dd.textContent)).toEqual([
    'a@example.org', 'b@example.org', '+1 234 (mobile)', '1 Main, York', '@ada',
    'Design', 'Book club', 'First note\n\nSecond note', 'Yes', 'Included',
  ])
  expect(document.querySelector('[src]')).toBeNull()
  expect(fetch).not.toHaveBeenCalled()
})

test('changing the primary updates the preview and submits exactly the reviewed merge', async () => {
  const onMerge = vi.fn()
  const onIgnore = vi.fn()
  await render(<ContactMergeModal contacts={contacts} onMerge={onMerge} onIgnore={onIgnore} />)
  await act(async () => groups()[0].querySelectorAll('input')[1].click())
  expect(preview().querySelector('strong').textContent).toBe('Ada B.')
  expect(preview().textContent).toContain('Second note\n\nFirst note')
  expect(preview().textContent).toContain('A@example.org')
  expect(onMerge).not.toHaveBeenCalled()
  button('Merge group').focus()
  await click('Merge group')
  expect(onMerge).toHaveBeenCalledTimes(1)
  expect(onMerge).toHaveBeenCalledWith({
    id: 2, card: {
      ...contacts[1].card, categories: ['Book club', 'Design'],
      personal: { notes: 'Second note\n\nFirst note' },
    },
  }, [contacts[0]])
  expect(onIgnore).not.toHaveBeenCalled()
  expect(groups()).toHaveLength(2)
  expect(document.activeElement).toBe(button('Close'))
})

test('Ignore dismisses one whole linked group for this opening, without invoking merge', async () => {
  const onMerge = vi.fn()
  const onIgnore = vi.fn()
  const linked = [...contacts, { id: 7, card: { phones: ['1234'], displayName: 'Ece' } }]
  const props = { onMerge, onIgnore, contacts: linked }
  await render(<ContactMergeModal {...props} />)
  expect(groups()).toHaveLength(2)
  expect(groups()[0].textContent).toContain('Same email')
  expect(groups()[0].textContent).toContain('Same phone')
  expect(groups()[0].textContent).toContain('Same name')
  await click('Ignore')
  expect(onIgnore).toHaveBeenCalledWith([...contacts.slice(0, 4), linked[6]])
  await render(<ContactMergeModal {...props} contacts={structuredClone(linked)} />)
  expect(groups()).toHaveLength(1)
  await click('Ignore')
  expect(onMerge).not.toHaveBeenCalled()
  expect(document.querySelector('[role="status"]').textContent).toBe('No duplicate contacts found')
  await render(<ContactMergeModal {...props} open={false} />)
  expect(document.querySelector('dialog')).toBeNull()
  await render(<ContactMergeModal {...props} />)
  expect(groups()).toHaveLength(2)
})

test('a pending merge prevents double submission and failure keeps the same selection for retry', async () => {
  const request = deferred()
  const onMerge = vi.fn().mockReturnValueOnce(request.promise)
  await render(<ContactMergeModal contacts={contacts.slice(0, 2)} onMerge={onMerge} />)
  await act(async () => groups()[0].querySelectorAll('input')[1].click())
  await click('Merge group')
  expect(button('Ignore').disabled).toBe(true)
  expect(groups()[0].querySelector('input').matches(':disabled')).toBe(true)
  await click('Merging…')
  expect(onMerge).toHaveBeenCalledTimes(1)
  await act(async () => request.resolve(Promise.reject(new Error('internal details'))))
  expect(document.querySelector('[role="alert"]').textContent).toBe('Could not merge contacts. Try again.')
  expect(groups()[0].querySelectorAll('input')[1].checked).toBe(true)
  await click('Merge group')
  expect(onMerge.mock.calls[1]).toEqual(onMerge.mock.calls[0])
  expect(document.querySelector('[role="alert"]')).toBeNull()
  expect(document.querySelector('[role="status"]').textContent).toBe('No duplicate contacts found')
})

test('traps Tab in both directions, uses the latest Escape handler and restores focus on close', async () => {
  const opener = document.createElement('button')
  document.body.append(opener)
  opener.focus()
  const onClose = vi.fn()
  const props = { contacts: contacts.slice(0, 2), onMerge: vi.fn() }
  await render(<ContactMergeModal {...props} onClose={onClose} />)
  expect(document.activeElement).toBe(button('Close'))
  await key('Tab', { shiftKey: true })
  expect(document.activeElement).toBe(button('Merge group'))
  await key('Tab')
  expect(document.activeElement).toBe(button('Close'))
  await key('Tab')
  expect(document.activeElement.getAttribute('role')).toBe('region')
  await key('Tab')
  expect(document.activeElement).toBe(document.querySelector('input:checked'))
  const latest = vi.fn()
  await render(<ContactMergeModal {...props} onClose={latest} />)
  await key('Escape')
  expect(onClose).not.toHaveBeenCalled()
  expect(latest).toHaveBeenCalledTimes(1)
  await render(null)
  expect(document.activeElement).toBe(opener)
})

test('empty state has a single focusable close action and isolates keyboard shortcuts', async () => {
  const onClose = vi.fn()
  const shortcut = vi.fn()
  window.addEventListener('keydown', shortcut)
  try {
    await render(<ContactMergeModal contacts={[contacts[0]]} onClose={onClose} />)
    expect(document.querySelector('[role="status"]').textContent).toBe('No duplicate contacts found')
    expect(document.querySelectorAll('button')).toHaveLength(1)
    await key('g')
    expect(shortcut).not.toHaveBeenCalled()
    await key('Tab')
    expect(document.activeElement).toBe(button('Close'))
    await click('Close')
    expect(onClose).toHaveBeenCalledTimes(1)
  } finally {
    window.removeEventListener('keydown', shortcut)
  }
})
