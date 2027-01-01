// @vitest-environment jsdom
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import LocalAiV2Actions from '../components/LocalAiV2Actions.jsx'
import { saveLocalAiPreferences } from '../utils/localAiApi.js'
import { button, click, deferred, render } from './render.jsx'

vi.mock('react-i18next', () => {
    const t = (key, vars) => key.replace(/\{\{(\w+)\}\}/g, (_, name) => vars[name])
    return { useTranslation: () => ({ t }) }
})

const text = 'Ada, send the report by Friday.'
const task = { title: 'Send report', due_hint: 'Friday', assignee_hint: 'Ada', quote_snippet: 'send the report' }
const event = { title: 'Review', date_hint: 'Thursday at 10:00 CET', duration_minutes: 45, participants: ['Ada', 'Jin'] }
const generated = data => Response.json({ done: true, response: JSON.stringify(data) })
const alert = () => document.querySelector('[role="alert"]')
const buttons = label => [...document.querySelectorAll('button')].filter(node => node.textContent === label)

function ollama(generate) {
    saveLocalAiPreferences({ enabled: true, model: 'local:7b' })
    const fetch = vi.fn(async (url, options) => {
        if (url.endsWith('/api/show')) return Response.json({ capabilities: ['completion'] })
        return generate(JSON.parse(options.body), options.signal)
    })
    vi.stubGlobal('fetch', fetch)
    return fetch
}

test('local-only controls require opt-in and a valid endpoint, including after preference changes', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await render(<LocalAiV2Actions text={text} />)
    expect(document.querySelector('section').getAttribute('aria-label')).toBe('Local AI')
    expect(document.querySelector('footer strong').textContent).toBe('Localhost only')
    expect(document.querySelector('footer').textContent).toContain('Runs locally via Ollama. No email text leaves your device.')
    expect(document.body.textContent).toContain('Enable Local AI')
    await act(async () => saveLocalAiPreferences({ enabled: true, endpoint_url: 'http://remote.example.test:11434' }))
    expect(document.body.textContent).toContain('loopback IP')
    for (const control of document.querySelectorAll('button,select')) expect(control.disabled).toBe(true)
    await click('Action Items')
    expect(fetch).not.toHaveBeenCalled()
})

test('renders evidence and calls Todo only on explicit approval, once per task', async () => {
    const saving = deferred()
    const onCreateTask = vi.fn(() => saving.promise)
    ollama(() => generated({ items: [task, { title: 'Check date', quote_snippet: 'Friday' }] }))
    await render(<LocalAiV2Actions text={text} onCreateTask={onCreateTask} />)
    await click('Action Items')
    expect(document.querySelector('blockquote').textContent).toBe(task.quote_snippet)
    expect(document.body.textContent).toContain('Assignee · Ada')
    expect(document.body.textContent).toContain('Due date · Friday')
    expect(onCreateTask).not.toHaveBeenCalled()
    const [first, second] = buttons('Add to Todo')
    expect(document.getElementById(first.getAttribute('aria-describedby')).textContent).toBe(task.title)
    await act(async () => {
        first.click()
        first.click()
    })
    expect(first.disabled).toBe(true)
    expect(second.disabled).toBe(false)
    expect(onCreateTask).toHaveBeenCalledExactlyOnceWith(task)
    await act(async () => saving.resolve())
    expect(button('Task added').disabled).toBe(true)
    await click('Add to Todo')
    expect(onCreateTask).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Check date' }))
})

test('displays each meeting time, preserves hints and allows a failed Calendar action to be retried', async () => {
    const onCreateEvent = vi.fn().mockRejectedValueOnce(new Error('private error')).mockResolvedValue(undefined)
    ollama(() => generated({ proposals: [event, { title: 'Follow up', participants: [] }] }))
    await render(<LocalAiV2Actions text={text} onCreateEvent={onCreateEvent} />)
    await click('Find meeting times')
    expect(document.body.textContent).toContain('Thursday at 10:00 CET · 45 min')
    expect(document.body.textContent).toContain('Time not specified')
    expect(document.body.textContent).toContain('Ada, Jin')
    expect(onCreateEvent).not.toHaveBeenCalled()
    await click('Add to Calendar')
    expect(alert().textContent).toBe('Something went wrong. Please try again.')
    expect(onCreateEvent).toHaveBeenCalledExactlyOnceWith(event)
    await click('Add to Calendar')
    expect(onCreateEvent).toHaveBeenCalledTimes(2)
    expect(button('Event added').disabled).toBe(true)
    expect(alert()).toBeNull()
})

test('summary quotes the right message exactly and displays markup as inert text in an RTL context', async () => {
    const snippet = 'موعد  الاجتماع\n<img src="tracker">'
    const thread = [text, snippet]
    const generate = vi.fn(() => generated({
        bullets: [{ text: 'Meeting', message_index: 1, quote_snippet: snippet }],
        missing_context_note: 'Date unknown',
    }))
    ollama(generate)
    await render(<div dir="rtl"><LocalAiV2Actions thread={thread} /></div>)
    expect(button('Action Items').disabled).toBe(true)
    await click('Cited summary')
    expect(JSON.parse(generate.mock.calls[0][0].prompt)).toEqual(thread)
    const quote = document.querySelector('ul li blockquote')
    expect(quote.textContent).toBe(snippet)
    expect(quote.dir).toBe('auto')
    expect(document.querySelector('img')).toBeNull()
    expect(document.body.textContent).toContain('Message 2')
    expect(document.body.textContent).toContain('Date unknown')
})

test('rejects unsupported quotes, then clears errors on valid empty results', async () => {
    const generate = vi.fn()
        .mockReturnValueOnce(generated({ bullets: [{ text: 'Invented', message_index: 0, quote_snippet: 'wrong' }] }))
        .mockReturnValueOnce(generated({ items: [] }))
        .mockReturnValueOnce(generated({ proposals: [] }))
        .mockReturnValueOnce(generated({ bullets: [] }))
    ollama(generate)
    await render(<LocalAiV2Actions text={text} />)
    await click('Cited summary')
    expect(alert().textContent).toContain('Could not verify')
    expect(document.body.textContent).not.toContain('Invented')
    await click('Action Items')
    expect(alert()).toBeNull()
    expect(document.body.textContent).toContain('No action items found.')
    await click('Find meeting times')
    expect(document.body.textContent).toContain('No proposed meetings found.')
    await click('Cited summary')
    expect(document.body.textContent).toContain('No cited summary available.')
})

test('polishes only the draft in the chosen tone and applies the exact rewrite once', async () => {
    const draft = 'Could you help me?'
    const rewrite = 'Please help.\nThank you.'
    const onApplyRewrite = vi.fn()
    const generate = vi.fn(() => generated({ text: rewrite }))
    ollama(generate)
    await render(<LocalAiV2Actions text={text} draft={draft} onApplyRewrite={onApplyRewrite} />)
    const select = document.querySelector('select')
    expect(select.labels[0].textContent).toContain('Reply tone')
    expect([...select.options].map(option => option.text)).toEqual(['Concise', 'Formal', 'Friendly', 'Direct'])
    for (const tone of ['concise', 'formal', 'friendly', 'direct']) {
        await act(async () => {
            select.value = tone
            select.dispatchEvent(new Event('change', { bubbles: true }))
        })
        expect(buttons('Apply rewrite')).toHaveLength(0)
        await click('Polish tone')
        const payload = generate.mock.lastCall[0]
        expect(payload.system).toContain(`Use a ${tone} tone.`)
        expect(JSON.parse(payload.prompt)).toEqual([draft])
        expect(document.body.textContent).toContain(rewrite)
    }
    expect(onApplyRewrite).not.toHaveBeenCalled()
    await click('Apply rewrite')
    expect(onApplyRewrite).toHaveBeenCalledExactlyOnceWith(rewrite)
    expect(button('Rewrite applied').disabled).toBe(true)
})

test('streaming waits for complete JSON and preserves multibyte characters across chunk boundaries', async () => {
    let stream
    const body = new ReadableStream({ start(controller) { stream = controller } })
    ollama(() => new Response(body))
    const draft = 'Günaydın'
    const bytes = new TextEncoder().encode([
        JSON.stringify({ done: false, response: '{"text":"Gün' }),
        JSON.stringify({ done: false, response: 'aydın"}' }),
        JSON.stringify({ done: true, response: '' }),
    ].join('\n'))
    const split = bytes.indexOf(0xc3) + 1
    await render(<LocalAiV2Actions draft={draft} onApplyRewrite={vi.fn()} />)
    await click('Polish tone')
    await act(async () => stream.enqueue(bytes.slice(0, split)))
    expect(document.querySelector('[role="status"]').textContent).toContain('Running')
    expect(buttons('Apply rewrite')).toHaveLength(0)
    expect(document.querySelector('[aria-live]').textContent).toBe('')
    await act(async () => {
        stream.enqueue(bytes.slice(split))
        stream.close()
    })
    expect(document.body.textContent).toContain(draft)
    expect(button('Apply rewrite').disabled).toBe(false)
    expect(document.activeElement).toBe(button('Polish tone'))
})

test('Escape and Cancel abort, restore focus and ignore late responses during a replacement request', async () => {
    const first = deferred()
    const second = deferred()
    const generate = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    ollama(generate)
    await render(<LocalAiV2Actions text={text} />)
    await click('Action Items')
    expect(button('Polish tone').disabled).toBe(true)
    expect(document.activeElement).toBe(button('Cancel'))
    expect(document.querySelector('[role="status"]').textContent).toContain('Waiting')
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    await act(async () => button('Cancel').dispatchEvent(escape))
    expect(escape.defaultPrevented).toBe(true)
    expect(generate.mock.calls[0][1].aborted).toBe(true)
    expect(document.activeElement).toBe(button('Action Items'))
    await click('Find meeting times')
    await act(async () => first.resolve(generated({ items: [task] })))
    expect(document.body.textContent).not.toContain(task.title)
    await click('Cancel')
    expect(generate.mock.calls[1][1].aborted).toBe(true)
    expect(document.activeElement).toBe(button('Find meeting times'))
    await act(async () => second.resolve(generated({ proposals: [event] })))
    expect(document.body.textContent).not.toContain(event.title)
    expect(alert()).toBeNull()
})

test('message, draft, account, opt-in changes and unmount invalidate old results and pending work', async () => {
    const generate = vi.fn(() => deferred().promise).mockReturnValueOnce(generated({ items: [task] }))
    ollama(generate)
    await render(<LocalAiV2Actions messageId="1" text={text} />)
    await click('Action Items')
    expect(document.body.textContent).toContain(task.title)
    await render(<LocalAiV2Actions messageId="2" text={text} />)
    expect(document.body.textContent).not.toContain(task.title)
    await click('Polish tone')
    await render(<LocalAiV2Actions messageId="2" text={text} draft="New draft" />)
    expect(generate.mock.lastCall[1].aborted).toBe(true)
    await click('Action Items')
    await act(async () => window.dispatchEvent(new Event('guvercin-account-session-changed')))
    expect(generate.mock.lastCall[1].aborted).toBe(true)
    await click('Find meeting times')
    await act(async () => saveLocalAiPreferences({ enabled: false }))
    expect(generate.mock.lastCall[1].aborted).toBe(true)
    await act(async () => saveLocalAiPreferences({ enabled: true }))
    await click('Cited summary')
    await render(null)
    expect(generate.mock.lastCall[1].aborted).toBe(true)
    expect(generate).toHaveBeenCalledTimes(5)
})

test('demo works without preferences or network and omits unusable callbacks', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await render(<LocalAiV2Actions text={text} demo />)
    expect(document.querySelector('footer strong').textContent).toBe('Demo mode')
    await click('Action Items')
    expect(document.querySelector('blockquote').textContent).toBe(text)
    expect(buttons('Add to Todo')).toHaveLength(0)
    await click('Find meeting times')
    expect(document.body.textContent).toContain('Project review')
    expect(buttons('Add to Calendar')).toHaveLength(0)
    await click('Cited summary')
    expect(document.querySelector('blockquote').textContent).toBe(text)
    await click('Polish tone')
    expect(buttons('Apply rewrite')).toHaveLength(0)
    expect(fetch).not.toHaveBeenCalled()
})
