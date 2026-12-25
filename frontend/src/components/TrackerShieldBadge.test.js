import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'
import { createInstance } from 'i18next'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nextProvider } from 'react-i18next'

register('../../scripts/jsx-loader.mjs', import.meta.url)
const { default: TrackerShieldBadge } = await import('./TrackerShieldBadge.jsx')
const i18n = createInstance()
await i18n.init({ lng: 'en', resources: { en: { translation: {} } } })

function badge(props) {
    return createElement(I18nextProvider, { i18n }, createElement(TrackerShieldBadge, props))
}

test('the shield is absent at zero and pluralizes a single block', () => {
    assert.equal(renderToStaticMarkup(badge({ count: 0 })), '')
    assert.match(renderToStaticMarkup(badge({ count: 1 })), /Blocked 1 tracker<\/span>/)
})

test('the portaled shield reveals inert, direction-isolated hostnames below the header', (t) => {
    const { window } = new JSDOM('<html dir="rtl"><header></header><main></main></html>')
    Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
    const main = window.document.querySelector('main')
    const buttonHost = window.document.querySelector('header')
    const root = createRoot(main)
    t.after(() => {
        act(() => root.unmount())
        window.close()
        delete globalThis.window
        delete globalThis.document
        delete globalThis.IS_REACT_ACT_ENVIRONMENT
    })
    const getDomains = t.mock.fn(() => ['pixel.example', 'open.example'])
    act(() => root.render(badge({ count: 3, getDomains, buttonHost })))

    const button = buttonHost.querySelector('button')
    const details = main.querySelector('ul')
    assert.equal(button.getAttribute('aria-label'), 'Blocked 3 trackers')
    assert.equal(button.getAttribute('aria-controls'), details.id)
    assert.equal(button.getAttribute('aria-expanded'), 'false')
    assert.equal(details.hidden, true)
    assert.equal(getDomains.mock.callCount(), 0)

    act(() => button.click())
    assert.equal(button.getAttribute('aria-expanded'), 'true')
    assert.equal(details.hidden, false)
    assert.equal(details.tabIndex, 0)
    assert.deepEqual([...details.querySelectorAll('li > bdi')].map((item) => item.textContent), ['pixel.example', 'open.example'])
    assert.equal(details.querySelector('a, img, iframe'), null)

    act(() => button.click())
    assert.equal(button.getAttribute('aria-expanded'), 'false')
    assert.equal(details.hidden, true)
})
