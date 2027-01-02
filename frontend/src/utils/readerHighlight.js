import { foldSearchText } from './searchText.js'

const sessions = new WeakMap()
const excluded = 'script,style,noscript,template,head,title,textarea,select,button,summary,svg,math,iframe,object,mark,[hidden],[inert],[aria-hidden="true"],[contenteditable="true"]'
const blocks = 'address,article,aside,blockquote,details,div,footer,h1,h2,h3,h4,h5,h6,header,li,main,p,pre,section,td,th'

function matcher(terms) {
    const literals = [...new Set(terms.map(term => foldSearchText(term).trim().replace(/\s+/g, ' ')).filter(Boolean))]
    if (!literals.length) return null
    // Prefer the longest literal at each position. No query syntax is executable.
    const pattern = literals.sort((a, b) => b.length - a.length)
        .map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
    return new RegExp(pattern, 'gu')
}

// Keep the original UTF-16 boundaries when folding removes combining marks,
// expands characters or collapses whitespace across inline elements.
function ranges(text, pattern) {
    const folded = foldSearchText(text).replace(/\s+/g, ' ')
    let offsets
    if (folded.length !== text.length || /[\u0300-\u036f]/.test(text)) {
        offsets = [0]
        for (const match of text.matchAll(/\s+|./gu)) {
            const part = match[0]
            const length = /\s/.test(part) ? 1 : foldSearchText(part).length
            for (let i = 0; i < length; i++) offsets.push(match.index + part.length)
            if (!length) offsets[offsets.length - 1] = match.index + part.length
        }
    }
    const hits = []
    for (const match of folded.matchAll(pattern)) {
        const start = match.index
        const end = start + match[0].length
        const from = offsets?.[start] ?? start
        const to = offsets?.[end] ?? end
        if (to > from) hits.push({ start: from, end: to })
    }
    return hits
}

/** Original text offsets for a plain-text reader rendering React fragments. */
export function findReaderMatches(text, positiveTerms) {
    const pattern = matcher(positiveTerms)
    return pattern ? ranges(text, pattern) : []
}

function hidden(element) {
    if (element.matches(excluded)) return true
    const style = element.ownerDocument.defaultView?.getComputedStyle(element) ?? element.style
    return style?.display === 'none' || style?.visibility === 'hidden' || style?.visibility === 'collapse'
}

// Each run can span inline formatting, never paragraphs, breaks or controls.
function textRuns(root) {
    const runs = []
    if (root.nodeType === 1 && hidden(root)) return runs
    let block
    let run
    const walker = root.ownerDocument.createTreeWalker(root, 1 | 4, { // SHOW_ELEMENT | SHOW_TEXT
        acceptNode(node) {
            if (node.nodeType === 3) return 1 // FILTER_ACCEPT
            if (node.matches('br,hr') || hidden(node)) {
                run = null
                return 2 // FILTER_REJECT prunes the entire subtree
            }
            if (node.matches(blocks)) run = null
            return 3 // FILTER_SKIP
        },
    })
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const parent = node.parentElement?.closest(blocks)
        if (!run || block !== parent) {
            block = parent
            run = []
            runs.push(run)
        }
        run.push(node)
    }
    return runs
}

function markRun(nodes, pattern) {
    const hits = ranges(nodes.map(node => node.data).join(''), pattern)
    const groups = hits.map(() => [])
    let offset = 0
    let first = 0
    for (const node of nodes) {
        const limit = offset + node.length
        while (first < hits.length && hits[first].end <= offset) first++
        let last = first
        while (last < hits.length && hits[last].start < limit) last++
        // Work right to left so the original node retains earlier offsets.
        for (let i = last - 1; i >= first; i--) {
            const start = Math.max(0, hits[i].start - offset)
            const end = Math.min(limit, hits[i].end) - offset
            if (start >= end) continue
            if (end < node.length) node.splitText(end)
            const piece = start ? node.splitText(start) : node
            const mark = node.ownerDocument.createElement('mark')
            mark.style.textDecoration = 'underline double currentColor'
            piece.replaceWith(mark)
            mark.appendChild(piece)
            groups[i].push(mark)
        }
        offset = limit
    }
    return groups
}

/**
 * Run after sanitization and quote folding. Pass parseSearchQuery(...).positiveTerms.
 * onChange receives the one-based position and total for a live status region.
 * Call clear on message change. Re-highlighting the same reader also cleans up.
 */
export function highlightReaderMatches(container, positiveTerms, { onChange, keyboardTarget } = {}) {
    const root = container.body ?? container
    sessions.get(root)?.clear()
    const pattern = matcher(positiveTerms)
    const groups = pattern ? textRuns(root).flatMap(nodes => markRun(nodes, pattern)) : []
    const target = keyboardTarget ?? root
    let index = -1

    function select(next) {
        if (!groups.length) return
        for (const mark of groups[index] ?? []) {
            mark.removeAttribute('aria-current')
            mark.style.removeProperty('outline')
        }
        index = (next + groups.length) % groups.length
        const current = groups[index]
        for (const mark of current) {
            mark.setAttribute('aria-current', 'true')
            mark.style.outline = '2px solid currentColor'
        }
        const anchor = current[0]
        for (let fold = anchor.closest('details:not([open])'); fold; fold = fold.parentElement?.closest('details:not([open])')) {
            fold.open = true
        }
        anchor.scrollIntoView?.({ block: 'center', inline: 'nearest' })
        onChange?.(index + 1, groups.length)
        return anchor
    }

    function keyDown(event) {
        if (event.defaultPrevented || event.isComposing) return
        if (event.key === 'F3') {
            event.preventDefault()
            select(index + (event.shiftKey ? -1 : 1))
        } else if (event.key === 'Escape') {
            event.preventDefault()
            clear()
        }
    }

    function clear() {
        if (sessions.get(root) !== session) return
        sessions.delete(root)
        target.removeEventListener('keydown', keyDown)
        const parents = new Set()
        for (const group of groups) {
            for (const mark of group) {
                if (!mark.parentNode) continue
                parents.add(mark.parentNode)
                mark.replaceWith(...mark.childNodes)
            }
        }
        for (const parent of parents) parent.normalize()
        groups.length = 0
        index = -1
        onChange?.(0, 0)
    }

    const session = {
        get count() { return groups.length },
        get index() { return index },
        next: () => select(index + 1),
        previous: () => select(index - 1),
        clear,
    }
    sessions.set(root, session)
    if (groups.length) {
        target.addEventListener('keydown', keyDown)
        const visible = groups.findIndex(([mark]) => !mark.closest('details:not([open])'))
        select(Math.max(0, visible))
    } else onChange?.(0, 0)
    return session
}
