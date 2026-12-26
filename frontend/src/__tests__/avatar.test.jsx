// @vitest-environment jsdom
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import { useAvatar } from '../utils/avatar.js'
import { deferred, render } from './render.jsx'

function AvatarProbe({ email }) {
    const { src } = useAvatar(email, 'Test User', 1)
    return src ? <img src={src} alt="" /> : null
}

test('avatars share the fetch, release URLs on unmount, and create a fresh URL from the cached blob', async () => {
    const response = deferred()
    const fetch = vi.fn(() => response.promise)
    vi.stubGlobal('fetch', fetch)
    const createObjectURL = vi.fn().mockReturnValueOnce('blob:one').mockReturnValueOnce('blob:two')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }))

    const email = 'shared@example.test'
    await render(<><AvatarProbe key="first" email={email} /><AvatarProbe key="second" email={email} /></>)
    expect(fetch).toHaveBeenCalledTimes(1)
    await render(<><AvatarProbe key="first" email={email} /></>)
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(false)
    await act(async () => response.resolve(new Response('image', { headers: { 'content-type': 'image/png' } })))
    expect(document.querySelector('img').src).toBe('blob:one')
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    await render(<div />)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:one')

    await render(<AvatarProbe email={email} />)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(document.querySelector('img').src).toBe('blob:two')
    await render(<div />)
    expect(revokeObjectURL).toHaveBeenLastCalledWith('blob:two')
})

test('when the last avatar unmounts, pending polling stops', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn(async () => new Response(null, { status: 202 }))
    vi.stubGlobal('fetch', fetch)
    await render(<AvatarProbe email="polling@example.test" />)
    await render(<div />)
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true)
    await act(async () => vi.advanceTimersByTimeAsync(10_000))
    expect(fetch).toHaveBeenCalledTimes(1)
})
