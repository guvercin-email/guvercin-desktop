import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, vi } from 'vitest'

let root
export async function render(element) {
    if (!root) {
        vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
        const container = document.createElement('div')
        document.body.append(container)
        root = createRoot(container)
    }
    await act(async () => root.render(element))
}

afterEach(async () => {
    if (root) {
        await act(async () => root.unmount())
        root = null
    }
    document.body.replaceChildren()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
    localStorage.clear()
    sessionStorage.clear()
})

export function button(label) {
    const target = [...document.querySelectorAll('button')].find((node) => node.textContent.trim() === label)
    if (!target) throw new Error(`Missing button: ${label}`)
    return target
}

export function click(label) {
    return act(async () => button(label).click())
}

export function deferred() {
    let resolve
    const promise = new Promise((done) => { resolve = done })
    return { promise, resolve }
}

export function changeValue(field, value) {
    const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
}
