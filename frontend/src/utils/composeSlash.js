import { Plugin, PluginKey, TextSelection } from 'prosemirror-state'
import { closeHistory, isHistoryTransaction } from 'prosemirror-history'
import { Slice } from 'prosemirror-model'

export const slashKey = new PluginKey('composeSlash')

const aliases = {
    snippet: ['snippet', 'text', 'metin'],
    template: ['template', 'şablon'],
    signature: ['signature', 'imza'],
    slots: ['slots', 'free', 'calendar', 'uygun'],
}

const fold = (text) => text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')

export function slashOptions(commands, query) {
    if (!query) return commands
    const prefix = fold(query)
    const matches = (word) => word && fold(word).startsWith(prefix)
    const byKind = commands.filter(({ kind }) => aliases[kind].some(matches))
    if (byKind.length) return byKind
    return commands.filter(({ shortcut, label }) => matches(shortcut?.replace(/^\//, '')) || matches(label))
}

// A template can also be inserted as a snippet, leaving the subject intact.
export function composeCommands(snippets, banks, t, calendarEnabled) {
    const commands = []
    const add = (entry, source, kind) => {
        if (!entry?.name) return
        const item = {
            source, kind, entry, id: entry.id ?? entry.name, label: entry.name, shortcut: entry.shortcut,
            description: source === 'account' ? t('Account') : t('Local'),
        }
        if (kind === 'template') commands.push({ ...item, kind: 'snippet' })
        commands.push(item)
    }
    for (const entry of snippets) if (!entry.studio) add(entry, 'account', ['template', 'signature'].includes(entry.kind) ? entry.kind : 'snippet')
    for (const entry of banks.templates) add(entry, 'local', 'template')
    for (const entry of banks.signatures) add(entry, 'local', 'signature')
    // Studio snippets live on this device. Starters must not displace saved phrases.
    for (const entry of snippets) if (entry.studio) add(entry, 'local', 'snippet')
    if (calendarEnabled) commands.push({ kind: 'slots', id: 'slots', label: t('Insert free slots') })
    return commands
}

export function slashTrigger(state) {
    const { selection } = state
    if (!(selection instanceof TextSelection) || !selection.empty) return null
    const { $from, from } = selection
    if ($from.parent.type.name !== 'paragraph') return null
    for (let i = 1; i < $from.depth; i++) {
        if ($from.node(i).type.name === 'blockquote') return null
    }
    const prefix = $from.parent.textBetween(0, $from.parentOffset, '', (node) =>
        node.type.name === 'hard_break' ? '\n' : '\uFFFC')
    const match = /(?:^|\s)\/(\p{L}*)$/u.exec(prefix)
    if (!match) return null
    const start = from - match[1].length - 1
    if (state.doc.rangeHasMark(start, from, state.schema.marks.link)) return null
    return { from: start, to: from, query: match[1], index: 0 }
}

export function setSlash(view, value) {
    view.dispatch(view.state.tr.setMeta(slashKey, value))
}

export function composeSlashPlugin({ options, choose, quoted, enabled }) {
    return new Plugin({
        key: slashKey,
        state: {
            init: () => null,
            apply(tr, previous, oldState, state) {
                const explicit = tr.getMeta(slashKey)
                if (explicit !== undefined) return explicit
                if (!tr.docChanged) return state.selection.eq(oldState.selection) ? previous : null
                if (!enabled() || tr.getMeta('composition') != null || tr.getMeta('paste')
                    || isHistoryTransaction(tr) || !oldState.selection.empty || quoted(oldState) || quoted(state)) return null
                const trigger = slashTrigger(state)
                if (!trigger) return null
                // Once dismissed, editing the same word must not reopen the menu.
                if (previous && tr.mapping.map(previous.from, -1) === trigger.from) return trigger
                return tr.mapping.map(oldState.selection.from, -1) <= trigger.from ? trigger : null
            },
        },
        props: {
            handleKeyDown(view, event) {
                const active = slashKey.getState(view.state)
                if (!active || event.isComposing || view.composing || event.keyCode === 229) return false
                const { key } = event
                if (key === 'Escape') {
                    setSlash(view, null)
                } else if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) {
                    return false
                } else if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Enter') {
                    const items = options(active.query)
                    if (!items.length) {
                        setSlash(view, null)
                        return false
                    }
                    if (!active.pending) {
                        const index = active.index % items.length
                        if (key === 'Enter') choose(view, items[index])
                        else setSlash(view, { ...active, index: (index + (key === 'ArrowDown' ? 1 : -1) + items.length) % items.length })
                    }
                } else return false
                event.stopPropagation()
                return true
            },
            handleDOMEvents: {
                keydown(view, event) {
                    if (event.key !== 'Tab' || !slashKey.getState(view.state)) return false
                    setSlash(view, null)
                    // Skip the list indentation keymap without preventing native Tab.
                    return true
                },
                blur(view) {
                    if (slashKey.getState(view.state)) setSlash(view, null)
                    return false
                },
                compositionstart(view) {
                    if (slashKey.getState(view.state)) setSlash(view, null)
                    return false
                },
            },
        },
    })
}

// All replacements, including deleting the command and swapping the trailing
// signature, belong to one undo step. Never synthesize clipboard events.
export function insertComposeContent(view, range, content, kind, previousSignature, command) {
    const { from, to } = range
    const tr = closeHistory(view.state.tr).setMeta(slashKey, null)
    if (kind === 'template') {
        tr.replaceWith(0, tr.doc.content.size, content.content)
    } else if (kind === 'signature') {
        tr.delete(from, to)
        const end = tr.doc.content.size
        const start = end - (previousSignature?.content.size || 0)
        const replace = previousSignature && start >= 0 && tr.doc.content.cut(start).eq(previousSignature.content)
        tr.replaceWith(replace ? start : end, end, content.content)
    } else if (kind === 'slots') {
        tr.replaceRange(from, to, new Slice(content.content, 0, 0))
    } else {
        // Open paragraph edges keep surrounding text on the same line.
        tr.replaceRange(from, to, Slice.maxOpen(content.content, false))
    }
    if (kind !== 'signature') {
        tr.setSelection(TextSelection.near(tr.doc.resolve(tr.mapping.map(to)), -1))
    }
    if (command) tr.setMeta('composeCommand', command)
    view.dispatch(tr.scrollIntoView())
    view.focus()
}
