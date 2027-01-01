// @vitest-environment jsdom
import { act } from 'react'
import { beforeEach, expect, test, vi } from 'vitest'
import SignatureStudioCard from '../components/SignatureStudioCard.jsx'
import { downloadBlob, isNativeDownloadAvailable, saveNativeDownload } from '../utils/api.js'
import { SIGNATURE_PACK_FORMAT, SIGNATURE_PACK_VERSION } from '../utils/signatureStudio.js'
import { button, changeValue, click, render } from './render.jsx'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key, vars) => key.replace(/\{\{(\w+)\}\}/g, (_, name) => String(vars?.[name] ?? '')),
  }),
}))

vi.mock('../utils/api.js', () => ({
  downloadBlob: vi.fn(),
  isNativeDownloadAvailable: vi.fn(),
  saveNativeDownload: vi.fn(),
}))

const change = (field, value) => act(async () => changeValue(field, value))

async function toggleCheckbox(labelText) {
  const label = [...document.querySelectorAll('label')].find((node) => node.textContent.trim() === labelText)
  if (!label) throw new Error(`Missing checkbox label: ${labelText}`)
  const checkbox = label.querySelector('input[type="checkbox"]')
  await act(async () => checkbox.click())
}

async function selectOption(select, value) {
  await act(async () => {
    select.value = value
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

async function importJsonFile(json) {
  const input = document.querySelector('input[type="file"]')
  const file = new File([json], 'guvercin-signatures.json', { type: 'application/json' })
  Object.defineProperty(input, 'files', { configurable: true, value: [file] })
  await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })))
}

beforeEach(() => {
  vi.resetAllMocks()
  isNativeDownloadAvailable.mockReturnValue(false)
})

test('renders accessible empty state with lowercase guvercin branding and zero network calls', async () => {
  const fetchSpy = vi.fn()
  vi.stubGlobal('fetch', fetchSpy)

  await render(<SignatureStudioCard accountId="acc-1" />)

  const section = document.querySelector('section.sig-studio')
  expect(section).not.toBeNull()
  const titleId = section.getAttribute('aria-labelledby')
  expect(document.getElementById(titleId).textContent).toBe('Signature studio')
  expect(document.body.textContent).toContain('guvercin')
  expect(document.body.textContent).not.toMatch(/Guvercin|Güvercin/)
  expect(document.body.textContent).toContain('No signatures yet')
  expect(button('Export JSON').disabled).toBe(true)
  expect(fetchSpy).not.toHaveBeenCalled()
})

test('creates, edits, inserts variable chips, configures rules, and deletes signatures', async () => {
  const onChange = vi.fn()
  await render(
    <SignatureStudioCard
      accountId="acc-1"
      onChange={onChange}
      previewContext={{
        name: 'Ada Lovelace',
        title: 'Engineer',
        company: 'guvercin',
        email: 'ada@example.com',
        pgpFingerprint: 'ABCD 1234',
        pronouns: 'she/her',
      }}
    />,
  )

  await click('New signature')

  const nameInput = document.querySelector('input[placeholder*="Work"]')
  const htmlTextarea = document.querySelectorAll('textarea')[0]
  const domainsInput = document.querySelector('input[placeholder*="example.com"]')

  await change(nameInput, 'Work Identity')
  await change(htmlTextarea, '<p><strong>{{name}}</strong><br>PGP: ')
  await act(async () => {
    htmlTextarea.focus()
    htmlTextarea.setSelectionRange(htmlTextarea.value.length, htmlTextarea.value.length)
  })
  await click('{{pgpFingerprint}}')
  expect(htmlTextarea.value).toContain('{{pgpFingerprint}}')

  // Live HTML preview expands variables safely
  const previewHtml = document.querySelector('.sig-studio__preview-html')
  expect(previewHtml.textContent).toContain('Ada Lovelace')
  expect(previewHtml.textContent).toContain('ABCD 1234')

  // Toggle to Plain text preview and verify RFC 3676 '-- \n' delimiter
  await click('Plain text')
  const previewPlain = document.querySelector('.sig-studio__preview-plain')
  expect(previewPlain.textContent.startsWith('-- \n')).toBe(true)
  expect(previewPlain.textContent).toContain('Ada Lovelace')
  expect(previewPlain.textContent).toContain('ABCD 1234')

  // Set per-domain rules and account default
  await change(domainsInput, 'client.example, *.partner.example')
  await toggleCheckbox('Account default')

  await click('Save signature')

  expect(onChange).toHaveBeenCalledTimes(1)
  const saved = onChange.mock.calls[0][0]
  expect(saved).toHaveLength(1)
  expect(saved[0].name).toBe('Work Identity')
  expect(saved[0].recipientDomains).toEqual(['client.example', '*.partner.example'])
  expect(saved[0].isAccountDefault).toBe(true)
  expect(document.querySelector('[role="status"]').textContent).toContain('Work Identity')

  // Create a second signature and set reply behavior pointing to the first
  await click('New signature')
  const secondName = document.querySelector('input[placeholder*="Work"]')
  await change(secondName, 'Full External')
  const replySelect = document.querySelector('select')
  await selectOption(replySelect, saved[0].id)
  await toggleCheckbox('Global default')
  await click('Save signature')

  expect(onChange).toHaveBeenCalledTimes(2)
  const listAfterSecond = onChange.mock.calls[1][0]
  expect(listAfterSecond).toHaveLength(2)
  expect(listAfterSecond[1].replySignatureId).toBe(saved[0].id)
  expect(listAfterSecond[1].isGlobalDefault).toBe(true)

  // Edit the second signature to enable skipOnReply (disables reply select)
  const editBtn = document.querySelector('button[aria-label="Edit Full External"]')
  await act(async () => editBtn.click())
  await toggleCheckbox('Skip signature on replies')
  expect(document.querySelector('select').disabled).toBe(true)
  await click('Save signature')
  expect(onChange.mock.calls[2][0][1].skipOnReply).toBe(true)
  expect(onChange.mock.calls[2][0][1].replySignatureId).toBeNull()

  // Delete the first signature
  const deleteBtn = document.querySelector('button[aria-label="Delete Work Identity"]')
  await act(async () => deleteBtn.click())
  expect(onChange.mock.calls[3][0]).toHaveLength(1)
  expect(document.querySelector('[role="status"]').textContent).toContain('deleted')
})

test('live HTML preview strips scripts, tracking pixels, and event handlers immediately', async () => {
  await render(<SignatureStudioCard accountId="acc-1" />)
  await click('New signature')

  const htmlTextarea = document.querySelectorAll('textarea')[0]
  await change(
    htmlTextarea,
    '<p onclick="alert(1)">Hello <strong>{{name}}</strong></p><script>window.__xss=1</script><img src="https://tracker.example/pixel.gif" width="1" height="1">',
  )

  const previewHtml = document.querySelector('.sig-studio__preview-html')
  expect(previewHtml.querySelector('script')).toBeNull()
  expect(previewHtml.querySelector('img')).toBeNull()
  expect(previewHtml.querySelector('p').getAttribute('onclick')).toBeNull()
  expect(previewHtml.textContent).toContain('Hello Alex Rivera')
})

test.each([false, true])('exports local JSON pack cleanly (native=%s) and strips unsafe HTML on import', async (native) => {
  isNativeDownloadAvailable.mockReturnValue(native)
  const initial = [
    {
      id: 'sig-1',
      name: 'Primary',
      html: '<p><strong>{{name}}</strong></p>',
      text: '',
      accountId: 'acc-1',
      recipientDomains: ['example.com'],
      isAccountDefault: true,
      isGlobalDefault: false,
      skipOnReply: false,
      replySignatureId: null,
    },
  ]

  await render(<SignatureStudioCard accountId="acc-1" initialSignatures={initial} />)

  await click('Export JSON')
  const saveFn = native ? saveNativeDownload : downloadBlob
  expect(saveFn).toHaveBeenCalledTimes(1)
  const [blob, filename] = saveFn.mock.calls[0]
  expect(filename).toBe('guvercin-signatures.json')
  expect(blob.type).toBe('application/json')
  const exportedPack = JSON.parse(await blob.text())
  expect(exportedPack.format).toBe(SIGNATURE_PACK_FORMAT)
  expect(exportedPack.version).toBe(SIGNATURE_PACK_VERSION)
  expect(exportedPack.signatures).toHaveLength(1)

  // Invalid JSON import reports accessible alert without losing existing signatures
  await importJsonFile('{invalid json')
  expect(document.querySelector('[role="alert"]').textContent).toContain('invalid')
  expect(document.body.textContent).toContain('Primary')

  // Hostile JSON import strips unsafe HTML and loads clean signatures
  const hostilePack = JSON.stringify({
    format: SIGNATURE_PACK_FORMAT,
    version: SIGNATURE_PACK_VERSION,
    signatures: [
      {
        id: 'imported-1',
        name: 'Imported Clean',
        html: '<p onmouseover="evil()">Safe <em>text</em></p><script>alert(1)</script><img src="https://tracker.example/p.gif">',
        text: '',
        accountId: null,
        recipientDomains: ['partner.example'],
        isAccountDefault: false,
        isGlobalDefault: true,
        skipOnReply: false,
        replySignatureId: null,
      },
    ],
  })

  await importJsonFile(hostilePack)
  expect(document.querySelector('[role="alert"]')).toBeNull()
  expect(document.querySelector('[role="status"]').textContent).toContain('Imported 1')
  const previewHtml = document.querySelector('.sig-studio__preview-html')
  expect(previewHtml.innerHTML).toBe('<p>Safe <em>text</em></p>')
  expect(previewHtml.querySelector('script')).toBeNull()
  expect(previewHtml.querySelector('img')).toBeNull()
})
