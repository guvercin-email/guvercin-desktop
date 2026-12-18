import { expect, test, vi } from 'vitest'
import { createKeysetPager } from '../utils/virtualWindow.js'

test('a synchronous fetch failure leaves a page retryable', async () => {
    const failure = new Error('Offline')
    const fetchPage = vi.fn()
        .mockImplementationOnce(() => { throw failure })
        .mockReturnValueOnce({ rows: ['message'], nextCursor: null })
    const pager = createKeysetPager({ fetchPage })
    await pager.ensureRange(0, 1)
    expect(pager.error).toBe(failure)
    expect(pager.isLoading).toBe(false)

    pager.retry()
    await vi.waitFor(() => expect(pager.getRow(0)).toBe('message'))
    expect(pager.error).toBeNull()
    expect(fetchPage).toHaveBeenCalledTimes(2)
})

test('jumping ahead does not start a cursor request while all fetch slots are occupied', async () => {
    let finish
    const olderPage = new Promise((resolve) => { finish = resolve })
    const fetchPage = vi.fn(({ cursor }) => ({ rows: [cursor ?? 0], nextCursor: (cursor ?? 0) + 1 }))
    const pager = createKeysetPager({ fetchPage, pageSize: 1, maxCachedPages: 2, maxConcurrent: 1 })
    for (let i = 0; i <= 2; i += 1) await pager.ensureRange(i, i + 1)
    fetchPage.mockReturnValueOnce(olderPage)
    const older = pager.ensureRange(0, 1)
    const jump = pager.ensureRange(9, 10)
    await Promise.resolve()
    expect(fetchPage).toHaveBeenCalledTimes(4)
    finish({ rows: [0], nextCursor: 1 })
    await Promise.all([older, jump])
    await vi.waitFor(() => expect(pager.getRow(9)).toBe(9))
    pager.dispose()
})
