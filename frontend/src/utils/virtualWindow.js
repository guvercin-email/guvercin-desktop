// Zero-dependency virtual scrolling for fixed-height rows.
//
// Everything here is plain arithmetic over integers so it can run on every
// scroll frame for lists of 100,000+ rows: no per-row work, no DOM access.
// The keyset pager keeps a bounded number of pages in memory and remembers
// only the cursor that starts each page, so any evicted page can be fetched
// again without OFFSET queries.

// Browsers stop growing an element somewhere past 17.8M px (Firefox) or
// 33.5M px (Chromium). Staying below keeps the scrollbar exact; at 56 px a
// row that is ~267,000 rows.
export const MAX_SAFE_SCROLL_HEIGHT = 15_000_000

function toCount(value) {
    const number = Math.floor(Number(value))
    return Number.isFinite(number) && number > 0 ? number : 0
}

function toPixels(value) {
    const number = Number(value)
    return Number.isFinite(number) && number > 0 ? number : 0
}

/**
 * Rows to render for the current scroll position.
 *
 * Returns `start` (inclusive) and `end` (exclusive) including overscan,
 * `firstVisible`/`lastVisible` (inclusive, without overscan, -1 when empty),
 * `offsetTop` (px of the first rendered row) and `totalHeight`.
 */
export function computeVisibleRange({ totalCount, itemHeight, scrollTop, viewportHeight, overscan = 4 }) {
    const count = toCount(totalCount)
    const height = toPixels(itemHeight)
    const totalHeight = count * height
    if (!count || !height) {
        return { start: 0, end: 0, firstVisible: -1, lastVisible: -1, offsetTop: 0, totalHeight }
    }
    const viewport = toPixels(viewportHeight)
    const maxScroll = Math.max(0, totalHeight - viewport)
    const top = Math.min(Math.max(0, Number(scrollTop) || 0), maxScroll)
    const extra = toCount(overscan)

    const firstVisible = Math.min(count - 1, Math.floor(top / height))
    // A viewport ending exactly on a row boundary does not show the next row.
    const bottom = top + viewport
    const lastVisible = viewport
        ? Math.min(count - 1, Math.max(firstVisible, Math.ceil(bottom / height) - 1))
        : firstVisible
    const start = Math.max(0, firstVisible - extra)
    const end = Math.min(count, lastVisible + 1 + extra)
    return { start, end, firstVisible, lastVisible, offsetTop: start * height, totalHeight }
}

/**
 * The scrollTop that brings row `index` into view with the least movement:
 * unchanged when it is already fully visible, aligned to the top when it is
 * above the viewport, and to the bottom when below. `align: 'start'|'center'|'end'`
 * forces an alignment. The result is clamped to the scrollable range when
 * `totalCount` is given.
 */
export function computeScrollTopForIndex({ index, itemHeight, scrollTop, viewportHeight, totalCount, align = 'auto' }) {
    const height = toPixels(itemHeight)
    const viewport = toPixels(viewportHeight)
    const current = Math.max(0, Number(scrollTop) || 0)
    const count = totalCount == null ? Infinity : toCount(totalCount)
    if (!height || !count) return 0
    const row = Math.min(Math.max(0, Math.floor(Number(index) || 0)), count - 1)
    const rowTop = row * height
    const rowBottom = rowTop + height
    const maxScroll = Number.isFinite(count) ? Math.max(0, count * height - viewport) : Infinity

    let next
    if (align === 'start') next = rowTop
    else if (align === 'end') next = rowBottom - viewport
    else if (align === 'center') next = rowTop - (viewport - height) / 2
    else if (rowTop < current) next = rowTop
    // A row taller than the viewport aligns its top so its start is readable.
    else if (rowBottom > current + viewport) next = height > viewport ? rowTop : rowBottom - viewport
    else next = current
    return Math.min(Math.max(0, next), maxScroll)
}

/**
 * The row index a navigation key moves to, or `null` for keys that do not
 * navigate. `pageSize` is how many rows a PageUp/PageDown jumps.
 */
export function nextIndexForKey(key, index, totalCount, pageSize = 10) {
    const count = toCount(totalCount)
    if (!count) return null
    const page = Math.max(1, toCount(pageSize))
    const current = Number.isInteger(index) && index >= 0 ? Math.min(index, count - 1) : -1
    const clamp = value => Math.min(count - 1, Math.max(0, value))
    switch (key) {
        case 'ArrowDown': return current < 0 ? 0 : clamp(current + 1)
        case 'ArrowUp': return current < 0 ? 0 : clamp(current - 1)
        case 'PageDown': return clamp(current + page)
        case 'PageUp': return clamp(current - page)
        case 'Home': return 0
        case 'End': return count - 1
        default: return null
    }
}

/**
 * A Map-backed least-recently-used cache. `get` and `set` mark an entry as
 * recently used; once `maxSize` is exceeded the oldest entry is evicted and
 * passed to `onEvict(key, value)`.
 */
export function createLruCache(maxSize, { onEvict } = {}) {
    const limit = Math.max(1, toCount(maxSize))
    const entries = new Map()
    return {
        get(key) {
            if (!entries.has(key)) return undefined
            const value = entries.get(key)
            entries.delete(key)
            entries.set(key, value)
            return value
        },
        peek(key) {
            return entries.get(key)
        },
        has(key) {
            return entries.has(key)
        },
        set(key, value) {
            entries.delete(key)
            entries.set(key, value)
            while (entries.size > limit) {
                const [oldKey, oldValue] = entries.entries().next().value
                entries.delete(oldKey)
                onEvict?.(oldKey, oldValue)
            }
            return this
        },
        delete(key) {
            return entries.delete(key)
        },
        clear() {
            entries.clear()
        },
        keys() {
            return [...entries.keys()]
        },
        get size() {
            return entries.size
        },
        get maxSize() {
            return limit
        },
    }
}

/**
 * Loads a keyset-paginated list on demand.
 *
 * `fetchPage({ cursor, limit, includeTotal, signal })` must resolve to
 * `{ rows, nextCursor, totalCount? }`; `nextCursor` is null on the last page.
 * Pages are fetched in order the first time (a keyset cursor only exists
 * once the previous page is known); afterwards any page can be fetched again
 * from its stored cursor, so only `maxCachedPages` pages stay in memory.
 * `onChange()` fires whenever rows, the total or the loading state change.
 */
export function createKeysetPager({ fetchPage, pageSize = 100, maxCachedPages = 50, maxConcurrent = 3, onChange } = {}) {
    if (typeof fetchPage !== 'function') throw new TypeError('fetchPage is required')
    const size = Math.max(1, toCount(pageSize))
    const concurrentLimit = Math.max(1, toCount(maxConcurrent))
    const pages = createLruCache(Math.max(2, toCount(maxCachedPages)))
    const inflight = new Map()
    let cursors = [null] // cursors[p] starts page p; undefined = not known yet
    let totalCount = null
    let lastPage = null // index of the final page once reached
    let wanted = null
    let generation = 0
    let controller = new AbortController()
    let error = null
    let disposed = false

    const notify = () => onChange?.()

    function knownPages() {
        return lastPage == null ? cursors.length : lastPage + 1
    }

    function load(page) {
        const gen = generation
        const cursor = cursors[page]
        const { signal } = controller
        // Register this page before calling a source that can throw synchronously.
        const promise = Promise.resolve().then(async () => {
            try {
                if (signal.aborted) return
                const result = await fetchPage({
                    cursor,
                    limit: size,
                    includeTotal: totalCount == null,
                    signal,
                })
                if (gen !== generation || (lastPage != null && page > lastPage)) return
                const rows = Array.isArray(result?.rows) ? result.rows : []
                pages.set(page, rows)
                if (lastPage == null && result?.totalCount != null) totalCount = Math.max(0, Number(result.totalCount) || 0)
                if (result?.nextCursor && rows.length) {
                    if (cursors.length === page + 1) cursors.push(result.nextCursor)
                    else cursors[page + 1] = result.nextCursor
                } else {
                    lastPage = page
                    cursors.length = page + 1
                    totalCount = page * size + rows.length
                }
            } catch (err) {
                if (gen !== generation || (lastPage != null && page > lastPage)) return
                error = err
            } finally {
                if (gen === generation) {
                    inflight.delete(page)
                    notify()
                    pump()
                }
            }
        })
        inflight.set(page, promise)
        return promise
    }

    function pump() {
        if (disposed || !wanted || error) return
        const [first, last] = wanted
        const limit = Math.min(last, knownPages() - 1)
        for (let page = first; page <= limit && inflight.size < concurrentLimit; page += 1) {
            if (pages.has(page) || inflight.has(page) || cursors[page] === undefined) continue
            load(page)
        }
        // Wanted rows beyond the known cursors arrive one page at a time.
        const frontier = cursors.length - 1
        if (inflight.size < concurrentLimit && lastPage == null && frontier < first && !inflight.has(frontier) && !pages.has(frontier)) {
            load(frontier)
        }
    }

    return {
        get pageSize() { return size },
        get totalCount() { return totalCount },
        get loadedCount() {
            return lastPage == null ? Math.max(0, cursors.length - 1) * size : totalCount ?? 0
        },
        get isLoading() { return inflight.size > 0 },
        get error() { return error },
        get cachedPages() { return pages.keys() },
        /** The row at `index`, or undefined while its page is not loaded. */
        getRow(index) {
            const page = Math.floor(index / size)
            return pages.peek(page)?.[index - page * size]
        },
        /** Ask for rows [start, end); pages in range become most recently used. */
        ensureRange(start, end) {
            const first = Math.max(0, Math.floor(Math.max(0, start) / size))
            // Never want more pages than the cache holds, or loading the last
            // would evict the first and the two would refetch each other.
            const last = Math.min(first + pages.maxSize - 1, Math.max(first, Math.floor(Math.max(0, end - 1) / size)))
            if (!wanted || wanted[0] !== first || wanted[1] !== last) error = null
            wanted = [first, last]
            for (let page = first; page <= last; page += 1) pages.get(page)
            pump()
            return Promise.all([...inflight.values()]).then(() => undefined)
        },
        /** Forget everything, cancel requests, and start over (new filters). */
        reset() {
            generation += 1
            controller.abort()
            controller = new AbortController()
            pages.clear()
            inflight.clear()
            cursors = [null]
            totalCount = null
            lastPage = null
            wanted = null
            error = null
            notify()
        },
        /** Retry after an error. */
        retry() {
            error = null
            pump()
            notify()
        },
        dispose() {
            disposed = true
            generation += 1
            controller.abort()
            inflight.clear()
            pages.clear()
        },
    }
}
