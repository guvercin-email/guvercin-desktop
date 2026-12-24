// @vitest-environment jsdom
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import { ComposeExitDialog } from '../pages/dashboard/MailDialogs.jsx'
import { render } from './render.jsx'

vi.mock('react-i18next', () => {
    const t = (key) => key
    return { useTranslation: () => ({ t, i18n: { language: 'en' } }) }
})

const labels = () => [...document.querySelectorAll('[role="dialog"] button')].map((node) => node.textContent.trim())
const key = (name, init = {}) => act(async () => {
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init }))
})

test('the compose exit prompt has no Send action and focuses Save to Drafts', async () => {
    const onAction = vi.fn()
    await render(<ComposeExitDialog handleComposeExitAction={onAction} composeActionBusy={false} />)
    expect(labels()).toEqual(['Save to Drafts', 'Continue Editing', 'Discard draft'])
    expect(document.activeElement.textContent).toBe('Save to Drafts')

    await act(async () => document.activeElement.click())
    expect(onAction).toHaveBeenLastCalledWith('save')
})

test('Escape keeps editing and app shortcuts do not leak past the prompt', async () => {
    const onAction = vi.fn()
    const behind = vi.fn()
    window.addEventListener('keydown', behind)
    try {
        await render(<ComposeExitDialog handleComposeExitAction={onAction} composeActionBusy={false} />)
        await key('g')
        await key('k', { metaKey: true })
        expect(behind).not.toHaveBeenCalled()
        await key('Escape')
        expect(onAction).toHaveBeenCalledTimes(1)
        expect(onAction).toHaveBeenLastCalledWith('cancel')
    } finally {
        window.removeEventListener('keydown', behind)
    }
})
