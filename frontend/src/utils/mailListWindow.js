// Window rendering for the dashboard mail list (`ul.db-mail-list`).
//
// The list lays mails out `cols` to a line (1 in the normal pane, 2-4 in
// fullscreen grid mode), every line `rowHeight` tall and `gap` apart, after
// the list's own top padding. Lines above and below the window are stood in
// for by two spacers, so the scroll height and every row's position match the
// fully rendered list exactly. Small lists are never windowed.

import { computeVisibleRange } from './virtualWindow.js'

// Above this many mails on a page the list renders only the visible window.
export const MAIL_LIST_WINDOW_THRESHOLD = 120
export const MAIL_LIST_OVERSCAN_LINES = 6
// Until a row has been measured: a one-line row of the default density.
export const MAIL_LIST_ESTIMATED_ROW_HEIGHT = 72

function toCount(value) {
    const number = Math.floor(Number(value))
    return Number.isFinite(number) && number > 0 ? number : 0
}

function toPixels(value) {
    const number = Number(value)
    return Number.isFinite(number) && number > 0 ? number : 0
}

export function shouldWindowMailList(count, threshold = MAIL_LIST_WINDOW_THRESHOLD) {
    return toCount(count) > toCount(threshold)
}

/**
 * Which mails to render. Returns `start` (inclusive) and `end` (exclusive)
 * mail indexes, always whole lines, and `spacerTop`/`spacerBottom`: the
 * height of each spacer element, which the list's `gap` then follows (0 = no
 * spacer). `lines` is the line count and `stride` the line pitch.
 */
export function computeMailListWindow({
    count,
    cols = 1,
    rowHeight,
    gap = 0,
    paddingTop = 0,
    scrollTop,
    viewportHeight,
    overscan = MAIL_LIST_OVERSCAN_LINES,
}) {
    const items = toCount(count)
    const perLine = Math.max(1, toCount(cols))
    const lines = Math.ceil(items / perLine)
    const height = toPixels(rowHeight)
    const spacing = toPixels(gap)
    const stride = height + spacing
    if (!items || !height) {
        return { start: 0, end: items, spacerTop: 0, spacerBottom: 0, lines, stride }
    }
    const range = computeVisibleRange({
        totalCount: lines,
        itemHeight: stride,
        scrollTop: (Number(scrollTop) || 0) - toPixels(paddingTop),
        viewportHeight,
        overscan,
    })
    // A spacer standing for n lines spans n pitches less the gap that the
    // list already puts after it.
    const spacerFor = (n) => (n > 0 ? n * stride - spacing : 0)
    return {
        start: range.start * perLine,
        end: Math.min(items, range.end * perLine),
        spacerTop: spacerFor(range.start),
        spacerBottom: spacerFor(lines - range.end),
        lines,
        stride,
    }
}

/**
 * The scrollTop that brings mail `index` fully into view with the least
 * movement (unchanged when it already is). The first line scrolls to 0 so
 * the list's top padding shows again.
 */
export function scrollTopForMailIndex({
    index,
    count,
    cols = 1,
    rowHeight,
    gap = 0,
    paddingTop = 0,
    scrollTop,
    viewportHeight,
}) {
    const current = Math.max(0, Number(scrollTop) || 0)
    const items = toCount(count)
    const height = toPixels(rowHeight)
    const perLine = Math.max(1, toCount(cols))
    if (!items || !height || !Number.isInteger(index) || index < 0 || index >= items) return current
    const line = Math.floor(index / perLine)
    const padding = toPixels(paddingTop)
    const lines = Math.ceil(items / perLine)
    const spacing = toPixels(gap)
    const viewport = toPixels(viewportHeight)
    const rowTop = padding + line * (height + spacing)
    const rowBottom = rowTop + height
    if (rowTop >= current && rowBottom <= current + viewport) return current
    if (line === 0 && rowTop < current) return 0
    const next = rowTop < current || height > viewport ? rowTop : rowBottom - viewport
    // The scroll container clamps this further when it reaches the end.
    const maxScroll = Math.max(0, padding + lines * (height + spacing) - viewport)
    return Math.min(Math.max(0, next), maxScroll)
}

/**
 * The uniform row height to use after measuring rendered rows: never lower
 * than the current one, so a taller row (one with label chips) grows every
 * row once instead of the window jumping back and forth.
 */
export function nextMailRowHeight(current, measured) {
    let height = toPixels(current)
    for (const value of measured || []) {
        const pixels = Math.ceil(toPixels(value))
        if (pixels > height) height = pixels
    }
    return height
}
