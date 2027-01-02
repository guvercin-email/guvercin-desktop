// @vitest-environment jsdom
import { act, useState } from 'react'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import TemplateFillModal from '../components/TemplateFillModal.jsx'
import { button, changeValue, click, render } from './render.jsx'

vi.mock('react-i18next', () => ({
    useTranslation: () => ({ t: (key) => key, i18n: { language: 'en-GB' } }),
}))

// jsdom lacks the native dialog methods. Keep keyboard handling and focus real.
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

const picker = () => document.querySelector('dialog select')
const fields = () => [...document.querySelectorAll('dialog input')]
const preview = () => document.querySelector('dialog section')
const insert = () => button('Insert into draft')
const edit = (field, value) => act(async () => changeValue(field, value))
const press = (key, options = {}) => act(async () => {
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
        key, bubbles: true, cancelable: true, ...options,
    }))
})
const choose = (id) => act(async () => {
    picker().value = id
    picker().dispatchEvent(new Event('change', { bubbles: true }))
})

const context = {
    recipient: { name: 'Ada Lovelace', email: 'ada@example.org' },
    sender: { name: 'Jo', email: 'jo@example.org' },
    now: new Date(2026, 11, 31),
}
const custom = {
    id: 'custom', name: 'Custom', subject: '{{recipient_first_name}} / {{custom_field}}',
    body: '{{custom_field}}\n{{today}}\n{{sender_email}}',
}

test('offers six starters, labels every field and clears edits on template change', async () => {
    await render(<TemplateFillModal context={context} onInsert={vi.fn()} onClose={vi.fn()} />)
    const dialog = document.querySelector('dialog')
    expect(dialog.open).toBe(true)
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(document.getElementById(dialog.getAttribute('aria-labelledby')).textContent).toBe('Templates')
    expect(picker().labels[0].textContent).toContain('Template')
    expect([...picker().options].map((option) => option.text)).toEqual([
        'Follow-up', 'Meeting request', 'Introduction', 'Out of office', 'Invoice sent', 'Thank you',
    ])
    expect(fields().map((field) => field.labels[0].textContent)).toEqual(['Topic', 'Recipient first name', 'Sender name'])
    expect(fields().every((field) => field.required && field.dir === 'auto')).toBe(true)
    expect(fields().map((field) => field.value)).toEqual(['', 'Ada', 'Jo'])
    expect(insert().disabled).toBe(true)
    await edit(fields()[0], 'a private project')
    expect(insert().disabled).toBe(false)
    await choose('meeting-request')
    expect(fields().map((field) => field.value)).toEqual(['', 'Ada', '', 'Jo'])
    expect(preview().textContent).not.toContain('a private project')
    expect(preview().textContent).toContain('{{proposed_time}}')
    expect(insert().disabled).toBe(true)
})

test('updates repeated fields live and inserts exactly the preview as plain text', async () => {
    const onInsert = vi.fn()
    const onClose = vi.fn()
    await render(<TemplateFillModal templates={[custom]} context={context} onInsert={onInsert} onClose={onClose} />)
    expect(fields().map((field) => field.value)).toEqual(['Ada', '', '31/12/2026', 'jo@example.org'])
    expect(preview().querySelector('[aria-live="polite"]')).toBeTruthy()
    await edit(fields()[0], 'Grace')
    await edit(fields()[1], 'R&D')
    expect(preview().querySelector('bdi').textContent).toBe('Grace / R&D')
    expect(preview().querySelector('p[dir="auto"]').textContent).toBe('R&D\n31/12/2026\njo@example.org')
    expect(onInsert).not.toHaveBeenCalled()
    await click('Insert into draft')
    expect(onInsert).toHaveBeenCalledExactlyOnceWith({
        subject: 'Grace / R&D', body: 'R&D\n31/12/2026\njo@example.org',
    })
    expect(onClose).toHaveBeenCalledTimes(1)
})

test('missing built-ins and whitespace block insertion even via a form submit event', async () => {
    const onInsert = vi.fn()
    await render(<TemplateFillModal templates={[custom]} onInsert={onInsert} onClose={vi.fn()} />)
    expect(preview().textContent).toContain('{{recipient_first_name}}')
    await edit(fields()[0], 'Sam')
    await edit(fields()[1], '  ')
    await edit(fields()[3], 'sender@example.org')
    expect(insert().disabled).toBe(true)
    await act(async () => {
        insert().form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(onInsert).not.toHaveBeenCalled()
    await edit(fields()[1], 'A')
    expect(insert().disabled).toBe(false)
    await edit(fields()[2], '')
    expect(insert().disabled).toBe(true)
    expect(preview().textContent).toContain('{{today}}')
})

test('updates untouched defaults when the draft changes without losing edits or focus', async () => {
    const props = { templates: [custom], onInsert: vi.fn(), onClose: vi.fn() }
    await render(<TemplateFillModal {...props} context={context} />)
    fields()[1].focus()
    await edit(fields()[1], 'Budget')
    await render(<TemplateFillModal {...props} context={{ ...context, recipient: { name: 'Lina' } }} />)
    expect(document.activeElement).toBe(fields()[1])
    expect(preview().textContent).toContain('Lina / Budget')
})

test('renders untrusted templates, context and input as inert text even in RTL content', async () => {
    const payload = '<img src=x onerror=alert(1)>'
    const template = { ...custom, name: '<svg/>', body: '<script>{{custom_field}}</script>' }
    await render(<TemplateFillModal templates={[template]} context={{ recipient: { firstName: payload } }}
        onInsert={vi.fn()} onClose={vi.fn()} />)
    await edit(fields()[1], 'مرحبا <svg onload=alert(1)>')
    expect(document.querySelector('dialog img, dialog script, dialog svg')).toBeNull()
    expect(preview().textContent).toContain(payload)
    expect(preview().textContent).toContain('<script>مرحبا <svg onload=alert(1)></script>')
    expect(preview().querySelector('p[dir="auto"]')).toBeTruthy()
})

test('supports templates with no placeholders and cancels without inserting', async () => {
    const onInsert = vi.fn()
    const onClose = vi.fn()
    const templates = [{ id: 'short', name: 'Short', subject: '', body: 'Received.' }]
    await render(<TemplateFillModal templates={templates} onInsert={onInsert} onClose={onClose} />)
    expect(fields()).toHaveLength(0)
    expect(insert().disabled).toBe(false)
    expect(preview().textContent).toContain('Received.')
    await click('Cancel')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onInsert).not.toHaveBeenCalled()
})

test('selects saved templates by name and prevents empty inserts for HTML-only entries', async () => {
    const templates = [
        { name: 'Rich', htmlBody: '<p>Never render this markup</p>' },
        { name: 'Saved', plainBody: 'Hello {{recipient_first_name}}' },
    ]
    await render(<TemplateFillModal templates={templates} context={context} onInsert={vi.fn()} onClose={vi.fn()} />)
    expect(insert().disabled).toBe(true)
    expect(preview().textContent).not.toContain('Never render')
    await choose('Saved')
    expect(preview().textContent).toContain('Hello Ada')
    expect(insert().disabled).toBe(false)
})

test('traps focus, ignores composing Escape, blocks app shortcuts and restores focus on dismissal', async () => {
    const onInsert = vi.fn()
    function Host() {
        const [open, setOpen] = useState(false)
        return (
            <>
                <button onClick={() => setOpen(true)}>Open</button>
                {open && <TemplateFillModal context={context} onClose={() => setOpen(false)} onInsert={onInsert} />}
            </>
        )
    }
    await render(<Host />)
    button('Open').focus()
    await click('Open')
    expect(document.activeElement).toBe(picker())
    const behind = vi.fn()
    window.addEventListener('keydown', behind)
    try {
        await press('k', { metaKey: true })
        expect(behind).not.toHaveBeenCalled()
    } finally {
        window.removeEventListener('keydown', behind)
    }
    await press('Tab', { shiftKey: true })
    expect(document.activeElement).toBe(button('Cancel'))
    await press('Tab')
    expect(document.activeElement).toBe(picker())
    await edit(fields()[0], 'Review')
    await press('Tab', { shiftKey: true })
    expect(document.activeElement).toBe(insert())
    await press('Escape', { isComposing: true })
    expect(picker()).toBeTruthy()
    await press('Escape')
    expect(document.querySelector('dialog')).toBeNull()
    expect(document.activeElement).toBe(button('Open'))
    expect(onInsert).not.toHaveBeenCalled()
})
