import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
    MAIL_LIST_WINDOW_THRESHOLD,
    computeMailListWindow,
    nextMailRowHeight,
    scrollTopForMailIndex,
    shouldWindowMailList,
} from './mailListWindow.js'

const ROWS = 60_000
const ROW = 74
const GAP = 8
const PAD = 12
const VIEWPORT = 900

// Total scroll content of the fully rendered list, padding excluded.
const fullHeight = (count, cols, row = ROW, gap = GAP) => {
    const lines = Math.ceil(count / cols)
    return lines * row + Math.max(0, lines - 1) * gap
}

// Height of the windowed list: spacers, rendered lines and the gaps between
// every element the list holds.
function windowedHeight({ start, end, spacerTop, spacerBottom }, cols, row = ROW, gap = GAP) {
    const renderedLines = Math.ceil((end - start) / cols)
    const elements = renderedLines + (spacerTop > 0) + (spacerBottom > 0)
    return spacerTop + spacerBottom + renderedLines * row + Math.max(0, elements - 1) * gap
}

describe('shouldWindowMailList', () => {
    test('small folders keep rendering every row', () => {
        assert.equal(shouldWindowMailList(0), false)
        assert.equal(shouldWindowMailList(50), false)
        assert.equal(shouldWindowMailList(MAIL_LIST_WINDOW_THRESHOLD), false)
        assert.equal(shouldWindowMailList(MAIL_LIST_WINDOW_THRESHOLD + 1), true)
        assert.equal(shouldWindowMailList(ROWS), true)
        assert.equal(shouldWindowMailList(Number.NaN), false)
    })
})

describe('computeMailListWindow', () => {
    test(`keeps the windowed list exactly as tall as all ${ROWS.toLocaleString('en')} rows`, () => {
        for (const cols of [1, 2, 3, 4]) {
            const full = fullHeight(ROWS, cols)
            for (let scrollTop = 0; scrollTop <= full + PAD; scrollTop += 9_973) {
                const range = computeMailListWindow({
                    count: ROWS, cols, rowHeight: ROW, gap: GAP, paddingTop: PAD, scrollTop, viewportHeight: VIEWPORT,
                })
                assert.equal(windowedHeight(range, cols), full, `cols=${cols} scrollTop=${scrollTop}`)
                assert.equal(range.start % cols, 0, 'windows start on a whole line')
                assert.ok(range.end - range.start <= cols * (Math.ceil(VIEWPORT / (ROW + GAP)) + 1 + 12))
            }
        }
    })

    test('every row on screen is rendered, at every scroll position', () => {
        const stride = ROW + GAP
        for (let scrollTop = 0; scrollTop < ROWS * stride; scrollTop += 4_391) {
            const { start, end } = computeMailListWindow({
                count: ROWS, rowHeight: ROW, gap: GAP, paddingTop: PAD, scrollTop, viewportHeight: VIEWPORT,
            })
            const top = scrollTop - PAD
            const first = Math.max(0, Math.floor(top / stride))
            const last = Math.min(ROWS - 1, Math.floor((top + VIEWPORT) / stride))
            assert.ok(start <= first && end > last, `scrollTop=${scrollTop}: [${start}, ${end}) misses [${first}, ${last}]`)
        }
    })

    test('the last rows render at the very bottom and the window clamps past it', () => {
        const range = computeMailListWindow({
            count: ROWS, rowHeight: ROW, gap: GAP, paddingTop: PAD, scrollTop: Number.MAX_SAFE_INTEGER, viewportHeight: VIEWPORT,
        })
        assert.equal(range.end, ROWS)
        assert.equal(range.spacerBottom, 0)
        assert.ok(range.spacerTop > 0)
        const partialLine = computeMailListWindow({
            count: ROWS + 1, cols: 4, rowHeight: ROW, gap: GAP, scrollTop: 1e12, viewportHeight: VIEWPORT,
        })
        assert.equal(partialLine.end, ROWS + 1, 'a part-filled last grid line is rendered')
    })

    test('the top of the list has no spacer', () => {
        const range = computeMailListWindow({
            count: ROWS, rowHeight: ROW, gap: GAP, paddingTop: PAD, scrollTop: 0, viewportHeight: VIEWPORT,
        })
        assert.equal(range.start, 0)
        assert.equal(range.spacerTop, 0)
    })

    test('unmeasured or empty lists fall back to rendering everything', () => {
        assert.deepEqual(
            computeMailListWindow({ count: 200, rowHeight: 0, scrollTop: 0, viewportHeight: VIEWPORT }),
            { start: 0, end: 200, spacerTop: 0, spacerBottom: 0, lines: 200, stride: 0 },
        )
        const empty = computeMailListWindow({ count: 0, rowHeight: ROW, scrollTop: 0, viewportHeight: VIEWPORT })
        assert.equal(empty.end, 0)
    })

    test('is cheap enough to run on every scroll frame', () => {
        const began = performance.now()
        for (let i = 0; i < 100_000; i += 1) {
            computeMailListWindow({
                count: ROWS, cols: 1 + (i % 4), rowHeight: ROW, gap: GAP, paddingTop: PAD,
                scrollTop: (i * 7_919) % (ROWS * ROW), viewportHeight: VIEWPORT,
            })
        }
        assert.ok(performance.now() - began < 1_000)
    })
})

describe('scrollTopForMailIndex', () => {
    const base = { count: ROWS, rowHeight: ROW, gap: GAP, paddingTop: PAD, viewportHeight: VIEWPORT }

    test('J/K through all rows keeps the selection on screen', () => {
        let scrollTop = 0
        const visible = (index) => {
            const top = PAD + index * (ROW + GAP)
            return top >= scrollTop - 0.5 && top + ROW <= scrollTop + VIEWPORT + 0.5
        }
        for (let index = 0; index < ROWS; index += 1) {
            scrollTop = scrollTopForMailIndex({ ...base, index, scrollTop })
            if (index % 997 === 0) assert.ok(visible(index), `J to ${index}`)
        }
        assert.ok(visible(ROWS - 1))
        for (let index = ROWS - 1; index >= 0; index -= 1) {
            scrollTop = scrollTopForMailIndex({ ...base, index, scrollTop })
            if (index % 997 === 0) assert.ok(visible(index), `K to ${index}`)
        }
        assert.equal(scrollTop, 0, 'back at the first row the top padding shows')
    })

    test('a row already on screen does not move the list', () => {
        assert.equal(scrollTopForMailIndex({ ...base, index: 3, scrollTop: 0 }), 0)
        const mid = PAD + 30_000 * (ROW + GAP)
        assert.equal(scrollTopForMailIndex({ ...base, index: 30_002, scrollTop: mid }), mid)
    })

    test('grid lines scroll as one', () => {
        const at = scrollTopForMailIndex({ ...base, cols: 4, index: 40_003, scrollTop: 0 })
        const sameLine = scrollTopForMailIndex({ ...base, cols: 4, index: 40_000, scrollTop: 0 })
        assert.equal(at, sameLine)
    })

    test('unknown selections leave the scroll alone', () => {
        assert.equal(scrollTopForMailIndex({ ...base, index: -1, scrollTop: 500 }), 500)
        assert.equal(scrollTopForMailIndex({ ...base, index: ROWS, scrollTop: 500 }), 500)
        assert.equal(scrollTopForMailIndex({ ...base, rowHeight: 0, index: 5, scrollTop: 500 }), 500)
    })
})

describe('nextMailRowHeight', () => {
    test('only ever grows, to the tallest measured row', () => {
        assert.equal(nextMailRowHeight(0, [70, 74.2, 71]), 75)
        assert.equal(nextMailRowHeight(90, [70, 74]), 90)
        assert.equal(nextMailRowHeight(74, []), 74)
        assert.equal(nextMailRowHeight(null, [Number.NaN, -3]), 0)
    })
})
