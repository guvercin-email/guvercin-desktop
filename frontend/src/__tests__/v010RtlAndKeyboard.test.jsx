// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import AttachmentHubDrawer from '../components/AttachmentHubDrawer.jsx'
import BackupRecoveryCard from '../components/BackupRecoveryCard.jsx'
import ContactMergeModal from '../components/ContactMergeModal.jsx'
import HeaderForensicsModal from '../components/HeaderForensicsModal.jsx'
import IcsInviteCard from '../components/IcsInviteCard.jsx'
import MailPrintPreviewModal from '../components/MailPrintPreviewModal.jsx'
import MigrationPlannerCard from '../components/MigrationPlannerCard.jsx'
import PgpKeyHealthCard from '../components/PgpKeyHealthCard.jsx'
import PrivacyShieldReportCard from '../components/PrivacyShieldReportCard.jsx'
import RuleBuilderModal from '../components/RuleBuilderModal.jsx'
import ScheduledSendDrawer from '../components/ScheduledSendDrawer.jsx'
import ShortcutChordHud from '../components/ShortcutChordHud.jsx'
import SignatureStudioCard from '../components/SignatureStudioCard.jsx'
import SnippetStudioModal from '../components/SnippetStudioModal.jsx'
import ThreadTimelineBar from '../components/ThreadTimelineBar.jsx'

const now = Date.UTC(2027, 0, 2, 12)
const button = name => screen.getByRole('button', { name })

// jsdom lacks native dialog opening. Leave focus and key handling to the components.
const dialogPrototype = HTMLDialogElement.prototype
const needsDialog = !dialogPrototype.showModal
beforeAll(() => {
  if (needsDialog) {
    dialogPrototype.showModal = function () { this.open = true }
    dialogPrototype.close = function () { this.open = false }
  }
})
afterAll(() => {
  if (needsDialog) {
    delete dialogPrototype.showModal
    delete dialogPrototype.close
  }
})

let user, outbound, opener
beforeEach(async () => {
  outbound = vi.fn()
  vi.stubGlobal('fetch', outbound)
  if (navigator.sendBeacon) vi.spyOn(navigator, 'sendBeacon').mockImplementation(outbound)
  vi.stubGlobal('WebSocket', outbound)
  vi.stubGlobal('EventSource', outbound)
  vi.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(outbound)
  vi.spyOn(window, 'open').mockImplementation(outbound)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  user = userEvent.setup()
  opener = document.createElement('button')
  opener.textContent = 'Open'
  document.body.append(opener)
  await user.tab()
  expect(document.activeElement).toBe(opener)
})

function checkOutput() {
  // Include accessible names, placeholders and iframe srcdoc as well as visible text.
  expect(document.body.innerHTML).not.toMatch(/G[üu]vercin/u)
  expect(document.querySelector('[src^="http"], [src^="//"], [srcset], link[rel="preload"]')).toBeNull()
}

afterEach(() => {
  try {
    checkOutput()
  } finally {
    cleanup()
    opener.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
  expect(outbound).not.toHaveBeenCalled()
})

// Walk the real Tab sequence. Stop on a cycle instead of focusing the target directly.
async function tabTo(target, shift = false) {
  const visited = new Set()
  while (document.activeElement !== target && !visited.has(document.activeElement)) {
    visited.add(document.activeElement)
    await user.tab({ shift })
  }
  expect(document.activeElement).toBe(target)
}

async function activate(target) {
  await tabTo(target)
  await user.keyboard('{Enter}')
}

describe.each([
  ['ar', 'اجتماع'],
  ['fa', 'گزارش'],
  ['he', 'פגישה'],
])('%s keyboard navigation in RTL', (lang, word) => {
  const i18n = createInstance()
  beforeAll(async () => {
    await i18n.init({
      lng: lang, resources: { [lang]: { translation: { Inbox: word } } },
      fallbackLng: false, keySeparator: false, nsSeparator: false,
      interpolation: { escapeValue: false },
    })
  })

  function mount(element) {
    const view = render(
      <I18nextProvider i18n={i18n}>
        <div lang={lang} dir="rtl">{element}</div>
      </I18nextProvider>,
    )
    const root = view.container.firstElementChild.firstElementChild
    expect(root.closest('[dir]').dir).toBe('rtl')
    expect(root.querySelector('[tabindex]:not([tabindex="0"], [tabindex="-1"])')).toBeNull()
    checkOutput()
    return view
  }

  async function overlay(Component, props, trapped = true) {
    const close = vi.fn()
    const view = mount(<Component {...props} onClose={close} />)
    const dialog = screen.getByRole('dialog', { name: /.+/ })
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    if (trapped) {
      const first = document.activeElement
      expect(dialog.contains(first)).toBe(true)
      await user.tab({ shift: true })
      expect(document.activeElement).not.toBe(first)
      expect(dialog.contains(document.activeElement)).toBe(true)
      await user.tab()
      expect(document.activeElement).toBe(first)
    }
    return async () => {
      checkOutput()
      expect(close).not.toHaveBeenCalled()
      expect(dialog.contains(document.activeElement)).toBe(true)
      await user.keyboard('{Escape}')
      expect(close).toHaveBeenCalledTimes(1)
      view.unmount()
      if (trapped) expect(document.activeElement).toBe(opener)
    }
  }

  test('AttachmentHubDrawer reaches the isolated filename and previews locally', async () => {
    const filename = word + '-42.pdf'
    const onPreview = vi.fn()
    const dismiss = await overlay(AttachmentHubDrawer, {
      messages: [{ id: 'm', subject: word, attachments: [{ id: 'a', filename, sizeBytes: 2048 }] }],
      onPreview,
    }, false)
    expect(screen.getByText(filename).tagName).toBe('BDI')
    await activate(button('Preview ' + filename))
    expect(onPreview).toHaveBeenCalledWith(expect.objectContaining({ filename }))
    await dismiss()
  })

  test('ScheduledSendDrawer expands the reschedule controls without sending', async () => {
    const onAction = vi.fn()
    const dismiss = await overlay(ScheduledSendDrawer, {
      items: [{ id: '1', subject: word, scheduledAt: now + 3600000, status: 'scheduled' }],
      nowMs: now, onAction,
    })
    expect(screen.getByText(word).dir).toBe('auto')
    const reschedule = button('Reschedule')
    await activate(reschedule)
    expect(reschedule.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByRole('group', { name: 'Quick reschedule presets' })).toBeTruthy()
    expect(onAction).not.toHaveBeenCalled()
    await dismiss()
  })

  test('BackupRecoveryCard reports invalid input and clears it via Shift+Tab and Enter', async () => {
    mount(<BackupRecoveryCard />)
    const input = screen.getByRole('textbox')
    expect(input.placeholder).toContain('guvercin')
    await tabTo(input)
    await user.keyboard(word)
    expect(screen.getByRole('alert').textContent).toBeTruthy()
    await tabTo(button('Clear'), true)
    await user.keyboard('{Enter}')
    expect(input.value).toBe('')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  test('PgpKeyHealthCard keeps fingerprints LTR and expands the rotation checklist', async () => {
    mount(<PgpKeyHealthCard nowMs={now} keys={[
      { fingerprint: 'A'.repeat(40), display_name: word, algorithm: 'Ed25519' },
    ]} />)
    expect(screen.getByText(/^AAAA /).dir).toBe('ltr')
    const toggle = screen.getByRole('button', { expanded: false })
    await activate(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByRole('region', { name: new RegExp(word) })).toBeTruthy()
  })

  test('PrivacyShieldReportCard narrows the audit window and isolates domains', async () => {
    mount(<PrivacyShieldReportCard nowMs={now} initialWindowDays={30} events={[
      { type: 'tracker_blocked', domain: 'old.example.test', timestampMs: now - 10 * 86400000, count: 3 },
    ]} />)
    expect(screen.getByText('old.example.test').dir).toBe('ltr')
    await activate(button('7d'))
    expect(button('7d').getAttribute('aria-pressed')).toBe('true')
    expect(button('30d').getAttribute('aria-pressed')).toBe('false')
    expect(screen.queryByText('old.example.test')).toBeNull()
  })

  test('SignatureStudioCard opens a local draft, accepts mixed text and cancels', async () => {
    const onChange = vi.fn()
    mount(<SignatureStudioCard initialSignatures={[]} onChange={onChange} />)
    await activate(button('New signature'))
    const name = screen.getByLabelText('Signature name')
    await tabTo(name)
    await user.keyboard('{Control>}a{/Control}' + word + ' 42')
    expect(name.value).toBe(word + ' 42')
    checkOutput()
    await activate(button('Cancel'))
    expect(screen.queryByLabelText('Signature name')).toBeNull()
    expect(onChange).not.toHaveBeenCalled()
  })

  test('MigrationPlannerCard switches source and preserves isolated folder names', async () => {
    const onSourceChange = vi.fn()
    const folder = word + '/2027'
    mount(<MigrationPlannerCard sourceFolders={[folder]} onSourceChange={onSourceChange} />)
    await activate(button('Outlook'))
    expect(onSourceChange).toHaveBeenCalledWith('outlook_eml_bundle')
    expect(button('Outlook').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getAllByText(folder)[0].tagName).toBe('BDI')
  })

  test('IcsInviteCard accepts an isolated event through the local reply callback', async () => {
    const onRespond = vi.fn()
    const icsText = [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'METHOD:REQUEST', 'BEGIN:VEVENT', 'UID:42@example.test',
      'DTSTART:20270315T140000Z', 'DTEND:20270315T150000Z', 'SUMMARY:' + word,
      'ORGANIZER:mailto:a@example.test', 'ATTENDEE:mailto:b@example.test', 'END:VEVENT', 'END:VCALENDAR',
    ].join('\r\n')
    mount(<IcsInviteCard icsText={icsText} attendeeEmail="b@example.test" onRespond={onRespond} />)
    expect(screen.getByText(word).dir).toBe('auto')
    await activate(button('Accept'))
    expect(onRespond).toHaveBeenCalledWith(expect.objectContaining({
      partstat: 'ACCEPTED', replyIcs: expect.stringContaining('METHOD:REPLY'),
    }))
    expect(button('Accept').getAttribute('aria-pressed')).toBe('true')
  })

  test('HeaderForensicsModal reveals the original LTR protocol text', async () => {
    const rawHeaders = 'From: a@example.test\r\nSubject: ' + word
    const dismiss = await overlay(HeaderForensicsModal, { rawHeaders })
    await activate(button(/^Show raw headers/))
    const raw = document.querySelector('pre')
    expect(raw.dir).toBe('ltr')
    expect(raw.textContent).toContain(word)
    await dismiss()
  })

  test.each([
    ['horizontal', 'ArrowRight', 'ArrowLeft'],
    ['vertical', 'ArrowDown', 'ArrowUp'],
  ])('ThreadTimelineBar (%s) has one node tab stop and supports arrows, Home, End and Enter', async (orientation, next, previous) => {
    const onSelectMessage = vi.fn()
    const messages = [1, 2, 3].map(id => ({
      id: String(id), dateMs: now + id * 60000, from: { name: word + id, address: id + '@example.test' },
    }))
    mount(<ThreadTimelineBar orientation={orientation} messages={messages} activeMessageId="1" onSelectMessage={onSelectMessage} />)
    const nodes = messages.map(({ from }) => {
      const node = button(new RegExp('^' + from.name + ','))
      if (orientation === 'vertical') expect(node.querySelector('bdi').textContent).toBe(from.name)
      return node
    })
    expect(nodes.map(node => node.tabIndex)).toEqual([0, -1, -1])
    await tabTo(nodes[0])
    for (const [key, index] of [[next, 1], [previous, 0], ['End', 2], ['Home', 0]]) {
      await user.keyboard('{' + key + '}')
      expect(document.activeElement).toBe(nodes[index])
      expect(onSelectMessage).toHaveBeenLastCalledWith(messages[index].id, expect.anything())
    }
    onSelectMessage.mockClear()
    await user.keyboard('{Enter}')
    expect(onSelectMessage).toHaveBeenCalledExactlyOnceWith('1', expect.anything())
  })

  test('SnippetStudioModal focuses the LTR shortcut then advances to an auto-direction title', async () => {
    const dismiss = await overlay(SnippetStudioModal, { initialSnippets: [] })
    await activate(button('New snippet'))
    const shortcut = document.activeElement
    expect(shortcut.dir).toBe('ltr')
    await user.keyboard('hello{Tab}' + word)
    expect(shortcut.value).toBe('hello')
    expect(document.activeElement.dir).toBe('auto')
    expect(document.activeElement.value).toBe(word)
    await dismiss()
  })

  test('ShortcutChordHud announces the prefix without stealing focus, cancels and completes', async () => {
    const onChord = vi.fn()
    mount(<ShortcutChordHud onChord={onChord} />)
    const hud = screen.getByRole('status')
    expect(hud.getAttribute('aria-live')).toBe('polite')
    await user.keyboard('g')
    expect(hud.textContent).toContain(word)
    expect(document.activeElement).toBe(opener)
    checkOutput()
    await user.keyboard('{Escape}i')
    expect(hud.textContent).toBe('')
    expect(onChord).not.toHaveBeenCalled()
    await user.keyboard('gi')
    expect(onChord).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: 'inbox', keys: 'g i' }))
    expect(document.activeElement).toBe(opener)
  })

  test('RuleBuilderModal adds a condition and moves focus to the new field', async () => {
    const dismiss = await overlay(RuleBuilderModal, { cachedMails: [] })
    expect(document.activeElement.dir).toBe('auto')
    await user.keyboard(word)
    await activate(button('Add condition'))
    const row = within(screen.getByRole('group', { name: 'Condition 2' }))
    expect(document.activeElement).toBe(row.getByRole('combobox', { name: 'Field' }))
    expect(row.getByLabelText('Value').dir).toBe('auto')
    await dismiss()
  })

  test('ContactMergeModal changes primary by arrow and ignores the group with Enter', async () => {
    const contacts = [1, 2].map(id => ({
      id, card: { displayName: word + id, emails: [{ value: 'a@example.test' }], photo: 'https://example.test/photo' },
    }))
    const onIgnore = vi.fn()
    const dismiss = await overlay(ContactMergeModal, { contacts, onIgnore })
    const radios = screen.getAllByRole('radio')
    await tabTo(radios[0])
    await user.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(radios[1])
    expect(radios[1].checked).toBe(true)
    expect(screen.getByRole('heading', { level: 3 }).querySelector('bdi').textContent).toBe(word + '2')
    await activate(button('Ignore'))
    expect(onIgnore).toHaveBeenCalledWith(contacts)
    expect(screen.queryByRole('radio')).toBeNull()
    await dismiss()
  })

  test('MailPrintPreviewModal focuses Close and accepts Enter', async () => {
    const onClose = vi.fn()
    mount(<MailPrintPreviewModal messages={[{ subject: word }]} onClose={onClose} />)
    expect(document.activeElement).toBe(button('Close'))
    await user.keyboard('{Enter}')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  test('MailPrintPreviewModal toggles compact layout locally and keeps remote images blocked', async () => {
    const messages = [{ subject: word, html_body: '<p>42</p><img src="https://example.test/pixel">' }]
    const dismiss = await overlay(MailPrintPreviewModal, { messages })
    const frame = screen.getByTitle('Message preview')
    const initial = frame.srcdoc
    expect(initial).toContain('lang="' + lang + '"')
    expect(initial).toContain(word)
    expect(frame.getAttribute('sandbox')).toBe('')
    const compact = screen.getByRole('checkbox', { name: 'Compact layout' })
    await tabTo(compact)
    await user.keyboard(' ')
    expect(compact.checked).toBe(true)
    expect(frame.srcdoc).not.toBe(initial)
    expect(frame.srcdoc).not.toContain('https://example.test/pixel')
    await dismiss()
  })
})
