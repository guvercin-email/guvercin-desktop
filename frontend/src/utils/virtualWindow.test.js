import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
    MAX_SAFE_SCROLL_HEIGHT,
    computeScrollTopForIndex,
    computeVisibleRange,
    createKeysetPager,
    createLruCache,
    nextIndexForKey,
} from './virtualWindow.js'
import { buildMessagesPath, fetchMessagePage } from './listApi.js'

const ROWS = 100_000
const H = 56

describe('computeVisibleRange', () => {
    test('renders only the viewport plus overscan at the top', () => {
        const range = computeVisibleRange({ totalCount: ROWS, itemHeight: H, scrollTop: 0, viewportHeight: 560, overscan: 5 })
        assert.deepEqual(range, {
            start: 0, end: 15, firstVisible: 0, lastVisible: 9, offsetTop: 0, totalHeight: ROWS * H,
        })
    })

    test('a partially visible row counts as visible', () => {
        const range = computeVisibleRange({ totalCount: ROWS, itemHeight: H, scrollTop: 30, viewportHeight: 560, overscan: 0 })
        assert.equal(range.firstVisible, 0)
        assert.equal(range.lastVisible, 10)
        assert.equal(range.offsetTop, 0)
    })

    test('clamps overscan at both ends of a 100,000-row list', () => {
        const maxScroll = ROWS * H - 600
        const bottom = computeVisibleRange({ totalCount: ROWS, itemHeight: H, scrollTop: maxScroll, viewportHeight: 600, overscan: 50 })
        assert.equal(bottom.end, ROWS)
        assert.equal(bottom.lastVisible, ROWS - 1)
        assert.equal(bottom.firstVisible, Math.floor(maxScroll / H))
        assert.equal(bottom.start, bottom.firstVisible - 50)
        assert.equal(bottom.offsetTop, bottom.start * H)

        const top = computeVisibleRange({ totalCount: ROWS, itemHeight: H, scrollTop: H * 3, viewportHeight: 600, overscan: 50 })
        assert.equal(top.start, 0)
        assert.equal(top.end, top.lastVisible + 51)
    })

    test('scrollTop past the end or before the start is clamped', () => {
        const past = computeVisibleRange({ totalCount: ROWS, itemHeight: H, scrollTop: 1e12, viewportHeight: 560, overscan: 2 })
        assert.equal(past.lastVisible, ROWS - 1)
        assert.equal(past.firstVisible, ROWS - 10)
        assert.equal(past.end, ROWS)
        const before = computeVisibleRange({ totalCount: ROWS, itemHeight: H, scrollTop: -500, viewportHeight: 560, overscan: 2 })
        assert.equal(before.start, 0)
        assert.equal(before.firstVisible, 0)
    })

    test('row boundaries are exact at every page of a 100,000-row list', () => {
        for (let row = 0; row < ROWS - 10; row += 997) {
            const range = computeVisibleRange({ totalCount: ROWS, itemHeight: H, scrollTop: row * H, viewportHeight: 10 * H, overscan: 0 })
            assert.equal(range.firstVisible, row)
            assert.equal(range.lastVisible, row + 9, `row ${row}`)
            assert.equal(range.end - range.start, 10)
        }
    })

    test('the rendered window stays small regardless of list size', () => {
        for (const totalCount of [1_000, 100_000, 250_000]) {
            const range = computeVisibleRange({ totalCount, itemHeight: H, scrollTop: totalCount * H / 2, viewportHeight: 900, overscan: 6 })
            assert.ok(range.end - range.start <= Math.ceil(900 / H) + 1 + 12)
        }
        assert.ok(250_000 * H <= MAX_SAFE_SCROLL_HEIGHT)
    })

    test('list shorter than the viewport', () => {
        const range = computeVisibleRange({ totalCount: 3, itemHeight: H, scrollTop: 400, viewportHeight: 800, overscan: 4 })
        assert.deepEqual(range, { start: 0, end: 3, firstVisible: 0, lastVisible: 2, offsetTop: 0, totalHeight: 3 * H })
    })

    test('degenerate inputs produce an empty range', () => {
        for (const input of [
            { totalCount: 0, itemHeight: H },
            { totalCount: ROWS, itemHeight: 0 },
            { totalCount: -5, itemHeight: H },
            { totalCount: NaN, itemHeight: H },
        ]) {
            const range = computeVisibleRange({ ...input, scrollTop: 0, viewportHeight: 500 })
            assert.equal(range.start, 0)
            assert.equal(range.end, 0)
            assert.equal(range.firstVisible, -1)
        }
        const noViewport = computeVisibleRange({ totalCount: 10, itemHeight: H, scrollTop: 0, viewportHeight: 0, overscan: 1 })
        assert.deepEqual([noViewport.firstVisible, noViewport.lastVisible, noViewport.end], [0, 0, 2])
    })

    test('runs fast enough for every scroll frame', () => {
        const started = performance.now()
        let sum = 0
        for (let i = 0; i < 200_000; i += 1) {
            sum += computeVisibleRange({ totalCount: ROWS, itemHeight: H, scrollTop: i * 13, viewportHeight: 800, overscan: 6 }).start
        }
        assert.ok(sum > 0)
        // 200k frames well under a second: ~16 ms frames have ample headroom.
        assert.ok(performance.now() - started < 1000)
    })
})

describe('computeScrollTopForIndex', () => {
    const base = { itemHeight: H, viewportHeight: 10 * H, totalCount: ROWS }

    test('leaves scroll alone when the row is fully visible', () => {
        assert.equal(computeScrollTopForIndex({ ...base, index: 15, scrollTop: 10 * H }), 10 * H)
        assert.equal(computeScrollTopForIndex({ ...base, index: 19, scrollTop: 10 * H }), 10 * H)
    })

    test('scrolls up to align a row above the viewport with the top', () => {
        assert.equal(computeScrollTopForIndex({ ...base, index: 4, scrollTop: 10 * H }), 4 * H)
        // A row cut off at the top also counts as above.
        assert.equal(computeScrollTopForIndex({ ...base, index: 10, scrollTop: 10 * H + 1 }), 10 * H)
    })

    test('scrolls down to align a row below the viewport with the bottom', () => {
        assert.equal(computeScrollTopForIndex({ ...base, index: 20, scrollTop: 10 * H }), 11 * H)
        assert.equal(computeScrollTopForIndex({ ...base, index: 500, scrollTop: 0 }), 491 * H)
    })

    test('the last of 100,000 rows lands exactly at the end', () => {
        const top = computeScrollTopForIndex({ ...base, index: ROWS - 1, scrollTop: 0 })
        assert.equal(top, ROWS * H - 10 * H)
        const range = computeVisibleRange({ ...base, scrollTop: top, overscan: 0 })
        assert.equal(range.lastVisible, ROWS - 1)
    })

    test('clamps out-of-range indexes and alignments', () => {
        assert.equal(computeScrollTopForIndex({ ...base, index: ROWS + 50, scrollTop: 0 }), ROWS * H - 10 * H)
        assert.equal(computeScrollTopForIndex({ ...base, index: -3, scrollTop: 5000 }), 0)
        assert.equal(computeScrollTopForIndex({ ...base, index: ROWS - 1, scrollTop: 0, align: 'start' }), ROWS * H - 10 * H)
        assert.equal(computeScrollTopForIndex({ ...base, index: 2, scrollTop: 0, align: 'center' }), 0)
        assert.equal(computeScrollTopForIndex({ ...base, index: 100, scrollTop: 0, align: 'center' }), 100 * H - 4.5 * H)
        assert.equal(computeScrollTopForIndex({ ...base, index: 100, scrollTop: 0, align: 'end' }), 91 * H)
    })

    test('a row taller than the viewport aligns its top', () => {
        assert.equal(computeScrollTopForIndex({ itemHeight: 400, viewportHeight: 300, totalCount: 10, index: 3, scrollTop: 0 }), 1200)
    })

    test('empty lists and missing heights scroll to 0', () => {
        assert.equal(computeScrollTopForIndex({ ...base, totalCount: 0, index: 5, scrollTop: 300 }), 0)
        assert.equal(computeScrollTopForIndex({ ...base, itemHeight: 0, index: 5, scrollTop: 300 }), 0)
    })
})

describe('nextIndexForKey', () => {
    test('arrow, page and edge keys', () => {
        assert.equal(nextIndexForKey('ArrowDown', -1, ROWS), 0)
        assert.equal(nextIndexForKey('ArrowDown', 5, ROWS), 6)
        assert.equal(nextIndexForKey('ArrowDown', ROWS - 1, ROWS), ROWS - 1)
        assert.equal(nextIndexForKey('ArrowUp', 0, ROWS), 0)
        assert.equal(nextIndexForKey('PageDown', ROWS - 3, ROWS, 10), ROWS - 1)
        assert.equal(nextIndexForKey('PageUp', 4, ROWS, 10), 0)
        assert.equal(nextIndexForKey('Home', 900, ROWS), 0)
        assert.equal(nextIndexForKey('End', 0, ROWS), ROWS - 1)
        assert.equal(nextIndexForKey('Enter', 3, ROWS), null)
        assert.equal(nextIndexForKey('ArrowDown', 3, 0), null)
        // An index left over from a longer list is clamped first.
        assert.equal(nextIndexForKey('ArrowUp', 500, 10), 8)
    })
})

describe('createLruCache', () => {
    test('evicts the least recently used entry', () => {
        const evicted = []
        const cache = createLruCache(3, { onEvict: (key, value) => evicted.push([key, value]) })
        cache.set('a', 1).set('b', 2).set('c', 3)
        assert.equal(cache.get('a'), 1) // a is now newest
        cache.set('d', 4)
        assert.deepEqual(evicted, [['b', 2]])
        assert.deepEqual(cache.keys(), ['c', 'a', 'd'])
        assert.equal(cache.peek('c'), 3) // peek does not refresh
        cache.set('e', 5)
        assert.deepEqual(evicted.at(-1), ['c', 3])
        assert.equal(cache.size, 3)
    })

    test('overwriting refreshes recency; clear and delete work', () => {
        const cache = createLruCache(2)
        cache.set(1, 'x').set(2, 'y').set(1, 'z').set(3, 'w')
        assert.deepEqual(cache.keys(), [1, 3])
        assert.equal(cache.get(1), 'z')
        assert.equal(cache.get(2), undefined)
        assert.ok(cache.delete(1))
        assert.ok(!cache.has(1))
        cache.clear()
        assert.equal(cache.size, 0)
    })

    test('stays bounded under 100,000 inserts', () => {
        const cache = createLruCache(500)
        for (let i = 0; i < ROWS; i += 1) cache.set(i, i)
        assert.equal(cache.size, 500)
        assert.equal(cache.keys()[0], ROWS - 500)
        assert.equal(createLruCache(0).maxSize, 1)
    })
})

function fakeServer(total) {
    const requests = []
    const all = Array.from({ length: total }, (_, i) => ({ id: String(i) }))
    async function fetchPage({ cursor, limit, includeTotal }) {
        requests.push({ cursor, includeTotal })
        await Promise.resolve()
        const start = cursor ? Number(cursor.cursor_uid) + 1 : 0
        const rows = all.slice(start, start + limit)
        const more = start + limit < total
        return {
            rows,
            nextCursor: more ? { cursor_ts: 0, cursor_uid: rows.at(-1).id } : null,
            totalCount: includeTotal ? total : null,
        }
    }
    return { fetchPage, requests }
}

describe('createKeysetPager', () => {
    test('loads pages in order up to a deep row and exposes them', async () => {
        const server = fakeServer(1_050)
        let changes = 0
        const pager = createKeysetPager({ fetchPage: server.fetchPage, pageSize: 100, onChange: () => { changes += 1 } })
        await pager.ensureRange(0, 20)
        assert.equal(pager.totalCount, 1_050)
        assert.equal(pager.getRow(19).id, '19')
        assert.equal(pager.getRow(150), undefined)

        await pager.ensureRange(520, 540)
        // Chained loads settle on their own; wait for the pager to go idle.
        while (pager.isLoading) await new Promise(resolve => setImmediate(resolve))
        assert.equal(pager.getRow(530).id, '530')
        assert.deepEqual(server.requests.map(r => r.cursor?.cursor_uid ?? null),
            [null, '99', '199', '299', '399', '499'])
        assert.deepEqual(server.requests.map(r => r.includeTotal), [true, false, false, false, false, false])
        assert.ok(changes >= 6)
    })

    test('finds the true end and corrects the total', async () => {
        const server = fakeServer(250)
        const pager = createKeysetPager({ fetchPage: server.fetchPage, pageSize: 100 })
        await pager.ensureRange(0, 1)
        for (let i = 0; i < 5 && pager.loadedCount < 250; i += 1) {
            await pager.ensureRange(200, 300)
            while (pager.isLoading) await new Promise(resolve => setImmediate(resolve))
        }
        assert.equal(pager.getRow(249).id, '249')
        assert.equal(pager.getRow(250), undefined)
        assert.equal(pager.totalCount, 250)
        assert.equal(pager.loadedCount, 250)
    })

    test('keeps memory bounded and refetches evicted pages by cursor', async () => {
        const server = fakeServer(2_000)
        const pager = createKeysetPager({ fetchPage: server.fetchPage, pageSize: 100, maxCachedPages: 3 })
        for (let page = 0; page < 10; page += 1) {
            await pager.ensureRange(page * 100, page * 100 + 10)
            while (pager.isLoading) await new Promise(resolve => setImmediate(resolve))
        }
        assert.equal(pager.cachedPages.length, 3)
        assert.equal(pager.getRow(5), undefined)
        const before = server.requests.length
        await pager.ensureRange(0, 10)
        assert.equal(pager.getRow(5).id, '5')
        assert.equal(server.requests.length, before + 1)
        assert.equal(server.requests.at(-1).cursor, null)
        await pager.ensureRange(300, 310)
        assert.equal(server.requests.at(-1).cursor.cursor_uid, '299')
    })

    test('reset drops stale responses and errors are retryable', async () => {
        let fail = true
        const server = fakeServer(300)
        const pager = createKeysetPager({
            pageSize: 100,
            fetchPage: async (options) => {
                if (fail) throw new Error('offline')
                return server.fetchPage(options)
            },
        })
        await pager.ensureRange(0, 10)
        assert.equal(pager.error.message, 'offline')
        fail = false
        pager.retry()
        while (pager.isLoading) await new Promise(resolve => setImmediate(resolve))
        assert.equal(pager.error, null)
        assert.equal(pager.getRow(0).id, '0')

        const slow = pager.ensureRange(100, 110)
        pager.reset()
        await slow
        assert.equal(pager.totalCount, null)
        assert.equal(pager.getRow(0), undefined)
        assert.deepEqual(pager.cachedPages, [])
    })

    test('concurrent successful pages do not silently retry a failed visible page', async () => {
        const server = fakeServer(500)
        let finishPage
        const laterPage = new Promise((resolve) => { finishPage = resolve })
        let failures = 0
        const pager = createKeysetPager({
            pageSize: 100,
            fetchPage: async (options) => {
                if (options.cursor?.cursor_uid === '99' && ++failures > 1) {
                    throw new DOMException('Read cancelled by the source', 'AbortError')
                }
                if (options.cursor?.cursor_uid === '199' && failures > 1) await laterPage
                return server.fetchPage(options)
            },
            maxCachedPages: 2,
        })
        for (let page = 0; page < 4; page += 1) await pager.ensureRange(page * 100, page * 100 + 1)
        const loading = pager.ensureRange(100, 300)
        await new Promise((resolve) => setImmediate(resolve))
        assert.equal(pager.error?.name, 'AbortError')
        finishPage()
        await loading
        assert.equal(pager.error?.name, 'AbortError')
        assert.equal(failures, 2)
        assert.equal(pager.getRow(200)?.id, '200')
        assert.equal(pager.isLoading, false)
    })

    test('requires a fetchPage function', () => {
        assert.throws(() => createKeysetPager({}), TypeError)
    })
})

describe('listApi', () => {
    test('builds the v2 path with only the filters in use', () => {
        assert.equal(buildMessagesPath(7), '/api/v2/offline/7/messages?mailbox=INBOX&limit=100')
        assert.equal(
            buildMessagesPath(7, {
                mailbox: 'Archive/2024', limit: 9999, cursor: { cursor_ts: 1700, cursor_uid: '42' },
                unreadOnly: true, starredOnly: true, search: '  a&b ', includeTotal: false,
            }),
            '/api/v2/offline/7/messages?mailbox=Archive%2F2024&limit=500&cursor_ts=1700&cursor_uid=42'
            + '&unread_only=true&starred_only=true&search=a%26b&include_total=false',
        )
        assert.throws(() => buildMessagesPath(null), TypeError)
    })

    test('maps the response and reports server errors', async (t) => {
        const responses = [
            Response.json({ rows: [{ id: '1' }], next_cursor: { cursor_ts: 1, cursor_uid: '1' }, has_more: true, total_count: 2 }),
            Response.json({ message: 'Account not found' }, { status: 400 }),
        ]
        const urls = []
        t.mock.method(globalThis, 'fetch', async (url, options) => {
            urls.push(new URL(url).pathname)
            assert.equal(options.cache, 'no-store')
            return responses.shift()
        })
        const page = await fetchMessagePage(3, { limit: 1 })
        assert.deepEqual(page, {
            rows: [{ id: '1' }], nextCursor: { cursor_ts: 1, cursor_uid: '1' }, hasMore: true, totalCount: 2,
        })
        await assert.rejects(fetchMessagePage(3), /Account not found/)
        assert.deepEqual(urls, ['/api/v2/offline/3/messages', '/api/v2/offline/3/messages'])
    })
})
