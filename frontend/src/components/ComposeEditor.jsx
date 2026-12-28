import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { EditorState, Plugin, TextSelection } from 'prosemirror-state'
import { Decoration, DecorationSet, EditorView } from 'prosemirror-view'
import { Schema, DOMParser as PmDOMParser, DOMSerializer } from 'prosemirror-model'
import { schema as basicSchema } from 'prosemirror-schema-basic'
import { addListNodes } from 'prosemirror-schema-list'
import { keymap } from 'prosemirror-keymap'
import { baseKeymap, setBlockType, toggleMark, wrapIn } from 'prosemirror-commands'
import { closeHistory, history, undo, redo } from 'prosemirror-history'
import { inputRules, wrappingInputRule, smartQuotes, emDash, ellipsis } from 'prosemirror-inputrules'
import { gapCursor } from 'prosemirror-gapcursor'
import { wrapInList, splitListItem, liftListItem, sinkListItem } from 'prosemirror-schema-list'
import { useComposeEditorContext } from '../context/ComposeEditorContext.jsx'
import { seedHtmlFromPlainText } from '../utils/composeHtml.js'
import { composeCommands, composeSlashPlugin, insertComposeContent, setSlash, slashKey, slashOptions } from '../utils/composeSlash.js'
import ComposeSlashMenu from './ComposeSlashMenu.jsx'
import ComposeIcon from './ComposeIcon.jsx'
import './ComposeEditor.css'

/* ─── Quoted original in a reply ───
 * A reply's quoted message arrives as plain paragraphs that start with the
 * "From: … / Date: … / Subject: …" header written by the mail section. The
 * plugin notes the text of those paragraphs when the draft loads and keeps
 * them marked as quoted (an inline-start rule, muted text) while the user
 * writes above or below them; anything the user types is never marked.
 * Decorations are display only: the saved and sent text is unchanged. */
const QUOTE_HEADER = /^From: .+Date: .+Subject: /s

function topLevelBlocks(doc) {
    const blocks = []
    doc.forEach((node, offset) => blocks.push({ node, offset }))
    return blocks
}

function findQuoteHeader(blocks) {
    return blocks.findIndex(({ node }) => node.isTextblock && QUOTE_HEADER.test(node.textContent))
}

function quotedReplyState(doc, quotedTexts = null) {
    const blocks = topLevelBlocks(doc)
    const header = findQuoteHeader(blocks)
    if (header < 0) return { quotedTexts, decorations: DecorationSet.empty }
    const texts = quotedTexts ?? new Set(blocks.slice(header + 1).map(({ node }) => node.textContent).filter(Boolean))
    const decorations = blocks.slice(header).flatMap(({ node, offset }, index) => {
        if (index > 0 && !texts.has(node.textContent)) return []
        const className = index === 0 ? 'ce-quoted ce-quoted--header' : 'ce-quoted'
        // dir="auto": the rule sits on the quote's own start side.
        return [Decoration.node(offset, offset + node.nodeSize, { class: className, dir: 'auto' })]
    })
    return { quotedTexts: texts, decorations: DecorationSet.create(doc, decorations) }
}

const quotedReplyPlugin = () => new Plugin({
    state: {
        init: (_config, state) => quotedReplyState(state.doc),
        apply: (tr, value) => (tr.docChanged ? quotedReplyState(tr.doc, value.quotedTexts) : value),
    },
    props: {
        decorations(state) {
            return this.getState(state).decorations
        },
    },
})

/* ─── Emoji palette ─── */
const EMOJIS = [
    '😀','😃','😄','😁','😆','😅','😂','🤣','😊','😇',
    '🙂','🙃','😉','😌','😍','🥰','😘','😗','😙','😚',
    '😋','😛','😜','🤪','😝','🤑','🤗','🤭','🤫','🤔',
    '🤐','🤨','😐','😑','😶','😏','😒','🙄','😬','🤥',
    '😌','😔','😪','🤤','😴','😷','🤒','🤕','🤢','🤮',
    '🥳','🤠','😎','🤓','🧐','😕','😟','🙁','😮','😯',
    '😲','😳','🥺','😦','😧','😨','😰','😥','😢','😭',
    '👍','👎','👏','🙏','🤝','💪','❤️','🔥','⭐','✨',
    '🎉','🎊','💯','✅','❌','⚡','💡','📎','📌','🔗',
]

/* ─── Build schema ─── */
function buildSchema() {
    const marks = {
        link: {
            attrs: { href: { default: '' }, title: { default: null } },
            inclusive: false,
            parseDOM: [{ tag: 'a[href]', getAttrs: (dom) => ({ href: dom.getAttribute('href'), title: dom.getAttribute('title') }) }],
            toDOM(node) { return ['a', { href: node.attrs.href, title: node.attrs.title, rel: 'noopener noreferrer' }, 0] },
        },
        em: basicSchema.spec.marks.get('em'),
        strong: basicSchema.spec.marks.get('strong'),
        underline: {
            parseDOM: [{ tag: 'u' }, { style: 'text-decoration=underline' }],
            toDOM() { return ['u', 0] },
        },
        strikethrough: {
            parseDOM: [{ tag: 's' }, { tag: 'del' }, { style: 'text-decoration=line-through' }],
            toDOM() { return ['s', 0] },
        },
        textColor: {
            attrs: { color: { default: '#000000' } },
            parseDOM: [{ style: 'color', getAttrs: (value) => value ? { color: value } : false }],
            toDOM(mark) { return ['span', { style: `color: ${mark.attrs.color}` }, 0] },
        },
        highlight: {
            attrs: { color: { default: '#ffff00' } },
            parseDOM: [{ style: 'background-color', getAttrs: (value) => value ? { color: value } : false }],
            toDOM(mark) { return ['span', { style: `background-color: ${mark.attrs.color}` }, 0] },
        },
        subscript: {
            excludes: 'superscript',
            parseDOM: [{ tag: 'sub' }],
            toDOM() { return ['sub', 0] },
        },
        superscript: {
            excludes: 'subscript',
            parseDOM: [{ tag: 'sup' }],
            toDOM() { return ['sup', 0] },
        },
        fontSize: {
            attrs: { size: { default: '14px' } },
            parseDOM: [{ style: 'font-size', getAttrs: (value) => value ? { size: value } : false }],
            toDOM(mark) { return ['span', { style: `font-size: ${mark.attrs.size}` }, 0] },
        },
        fontFamily: {
            attrs: { family: { default: 'sans-serif' } },
            parseDOM: [{ style: 'font-family', getAttrs: (value) => value ? { family: value } : false }],
            toDOM(mark) { return ['span', { style: `font-family: ${mark.attrs.family}` }, 0] },
        },
    }

    const baseNodes = basicSchema.spec.nodes
        .update('paragraph', {
            ...basicSchema.spec.nodes.get('paragraph'),
            attrs: {
                align: { default: null },
                lineHeight: { default: null },
            },
            parseDOM: [{
                tag: 'p',
                getAttrs: (dom) => ({
                    align: dom.style.textAlign || null,
                    lineHeight: dom.style.lineHeight || null,
                }),
            }],
            toDOM(node) {
                const styleParts = []
                if (node.attrs.align) styleParts.push(`text-align: ${node.attrs.align}`)
                if (node.attrs.lineHeight) styleParts.push(`line-height: ${node.attrs.lineHeight}`)
                const style = styleParts.length ? styleParts.join('; ') : undefined
                return ['p', { style }, 0]
            },
        })
        .update('image', {
            inline: true,
            attrs: {
                src: { default: null },
                alt: { default: null },
                title: { default: null },
                width: { default: null },
                height: { default: null },
            },
            group: 'inline',
            draggable: true,
            parseDOM: [{
                tag: 'img[src]',
                getAttrs: (dom) => ({
                    src: dom.getAttribute('src'),
                    alt: dom.getAttribute('alt'),
                    title: dom.getAttribute('title'),
                    width: dom.getAttribute('width'),
                    height: dom.getAttribute('height'),
                }),
            }],
            toDOM(node) {
                const { src, alt, title, width, height } = node.attrs
                return ['img', { src, alt, title, width, height, style: 'max-width:100%' }]
            },
        })

    const withTable = baseNodes.append({
        table: {
            group: 'block',
            content: 'table_row+',
            isolating: true,
            parseDOM: [{ tag: 'table' }],
            toDOM: () => ['table', { style: 'border-collapse: collapse' }, ['tbody', 0]],
        },
        table_row: {
            content: '(table_cell | table_header)+',
            parseDOM: [{ tag: 'tr' }],
            toDOM: () => ['tr', 0],
        },
        table_cell: {
            content: 'block+',
            isolating: true,
            parseDOM: [{ tag: 'td' }],
            toDOM: () => ['td', { style: 'border: 1px solid #888; padding: 4px' }, 0],
        },
        table_header: {
            content: 'block+',
            isolating: true,
            parseDOM: [{ tag: 'th' }],
            toDOM: () => ['th', { style: 'border: 1px solid #888; padding: 4px' }, 0],
        },
    })
    const withList = addListNodes(withTable, 'paragraph block*', 'block')

    return new Schema({ nodes: withList, marks })
}

/* ─── Helpers ─── */
function markActive(state, markType) {
    const { from, $from, to, empty } = state.selection
    if (empty) return !!markType.isInSet(state.storedMarks || $from.marks())
    return state.doc.rangeHasMark(from, to, markType)
}

function getMarkAttr(state, markType, attrName) {
    const { from, $from, to, empty } = state.selection
    if (empty) {
        const stored = state.storedMarks || $from.marks()
        const mark = markType.isInSet(stored)
        return mark ? mark.attrs[attrName] : null
    }
    let value = null
    state.doc.nodesBetween(from, to, (node) => {
        const mark = markType.isInSet(node.marks)
        if (mark) value = mark.attrs[attrName]
    })
    return value
}

function currentParagraph(state) {
    const { $from } = state.selection
    for (let depth = $from.depth; depth >= 0; depth -= 1) {
        const node = $from.node(depth)
        if (node?.type?.name === 'paragraph') {
            return node
        }
    }
    return null
}

function getParagraphAttr(state, attrName) {
    const paragraph = currentParagraph(state)
    return paragraph?.attrs?.[attrName] ?? null
}

function setAlignment(state, dispatch, align) {
    const { from, to } = state.selection
    const tr = state.tr
    state.doc.nodesBetween(from, to, (node, pos) => {
        if (node.type.name === 'paragraph') {
            tr.setNodeMarkup(pos, undefined, { ...node.attrs, align: align || null })
        }
    })
    if (dispatch) dispatch(tr)
    return true
}

function setLineSpacing(state, dispatch, lineHeight) {
    const { from, to, empty, $from } = state.selection
    const tr = state.tr

    if (empty) {
        for (let depth = $from.depth; depth >= 0; depth -= 1) {
            const node = $from.node(depth)
            if (node?.type?.name === 'paragraph') {
                tr.setNodeMarkup($from.before(depth), undefined, { ...node.attrs, lineHeight })
                break
            }
        }
    } else {
        state.doc.nodesBetween(from, to, (node, pos) => {
            if (node.type.name === 'paragraph') {
                tr.setNodeMarkup(pos, undefined, { ...node.attrs, lineHeight })
            }
        })
    }

    if (!tr.docChanged) return false
    if (dispatch) dispatch(tr)
    return true
}

function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
        reader.onerror = () => reject(reader.error || new Error('File could not be read'))
        reader.readAsDataURL(file)
    })
}

function clearFormatting(state, dispatch) {
    const { from, to } = state.selection
    if (from === to) return false
    const tr = state.tr
    for (const [, markType] of Object.entries(state.schema.marks)) {
        tr.removeMark(from, to, markType)
    }
    if (dispatch) dispatch(tr)
    return true
}

function changeCaseCommand(state, dispatch) {
    const { from, to } = state.selection
    if (from === to) return false
    const text = state.doc.textBetween(from, to)
    let transformed
    if (text === text.toLowerCase()) {
        transformed = text.toUpperCase()
    } else if (text === text.toUpperCase()) {
        transformed = text.replace(/\w\S*/g, (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    } else {
        transformed = text.toLowerCase()
    }
    if (dispatch) {
        dispatch(state.tr.insertText(transformed, from, to))
    }
    return true
}

/* ─── Input rules ─── */
function buildInputRules(schema) {
    const rules = smartQuotes.concat(ellipsis, emDash)
    if (schema.nodes.blockquote) {
        rules.push(wrappingInputRule(/^\s*>\s$/, schema.nodes.blockquote))
    }
    if (schema.nodes.ordered_list) {
        rules.push(wrappingInputRule(
            /^(\d+)\.\s$/,
            schema.nodes.ordered_list,
            (match) => ({ order: Number(match[1]) }),
            (match, node) => node.childCount + node.attrs.order === Number(match[1]),
        ))
    }
    if (schema.nodes.bullet_list) {
        rules.push(wrappingInputRule(/^\s*([-+*])\s$/, schema.nodes.bullet_list))
    }
    return inputRules({ rules })
}

/* ─── Serializer ─── */
function serializeToHtml(schema, doc) {
    const serializer = DOMSerializer.fromSchema(schema)
    const fragment = serializer.serializeFragment(doc.content)
    const div = document.createElement('div')
    div.appendChild(fragment)
    return div.innerHTML
}

function parseFromHtml(schema, html) {
    const div = document.createElement('div')
    div.innerHTML = html || '<p></p>'
    return PmDOMParser.fromSchema(schema).parse(div)
}

// Apply the same policy to plain URL pastes and links in rich clipboard
// content. Keep the original string so signed query parameters round-trip.
function safeWebAddress(value) {
    const raw = value?.trim()
    if (!/^https?:\/\/[^/\s?#]/i.test(raw) || /[\s\\\p{Cc}\p{Cf}]/u.test(raw)) return null
    try {
        const url = new URL(raw)
        return url.hostname && !url.username && !url.password ? raw : null
    } catch {
        return null
    }
}

function pasteLink(view, event) {
    const { selection, doc, schema } = view.state
    const { from, to, $from, $to } = selection
    const data = event.clipboardData
    if (!view.editable || view.composing || !(selection instanceof TextSelection)
        || selection.empty || !$from.sameParent($to) || !$from.parent.type.allowsMarkType(schema.marks.link)
        || !data || data.files?.length || Array.from(data.types || []).some((type) => type === 'text/html' || type === 'Files')
        || data.getData('text/html') || doc.rangeHasMark(from, to, schema.marks.link)) return false
    const href = safeWebAddress(data.getData('text/plain'))
    if (!href || doc.slice(from, to).content.content.some((node) => !node.isText)) return false
    const link = schema.marks.link.create({ href, title: null })
    view.dispatch(closeHistory(view.state.tr).addMark(from, to, link))
    return true
}

function clipboardParser(schema) {
    const rules = PmDOMParser.schemaRules(schema).map((rule) => rule.mark !== 'link' ? rule : {
        ...rule,
        getAttrs(dom) {
            const href = safeWebAddress(dom.getAttribute('href'))
            return href ? { href, title: dom.getAttribute('title') } : false
        },
    })
    return new PmDOMParser(schema, rules)
}

function commandDocument(schema, entry) {
    // Keep saved HTML inert until the schema has extracted supported nodes.
    const template = document.createElement('template')
    template.innerHTML = entry.htmlBody || seedHtmlFromPlainText(entry.plainBody)
    template.content.querySelectorAll('img,style,script').forEach((node) => node.remove())
    return clipboardParser(schema).parse(template.content)
}

/* ─── Component ─── */
export default function ComposeEditor({
    ref,
    accountId,
    draftId,
    slash,
    initialContent,
    onChange,
    lineSpacing = '1.6',
    toolbarVisible = true,
    onInlineImageFilesSelected,
}) {
    const { t } = useTranslation()
    const editorRef = useRef(null)
    const viewRef = useRef(null)
    const [editorState, setEditorState] = useState(null)
    const onChangeRef = useRef(onChange)
    const lastSelectionRef = useRef(null)
    const lastHtmlRef = useRef(initialContent || '')
    const initialContentRef = useRef(initialContent)
    const lineSpacingValueRef = useRef(lineSpacing)

    useEffect(() => {
        onChangeRef.current = onChange
    }, [onChange])

    useEffect(() => {
        initialContentRef.current = initialContent
    }, [initialContent])

    useEffect(() => {
        lineSpacingValueRef.current = lineSpacing
    }, [lineSpacing])

    /* Popups */
    const [showEmoji, setShowEmoji] = useState(false)
    const [showLink, setShowLink] = useState(false)
    const [linkUrl, setLinkUrl] = useState('')
    const [linkTitle, setLinkTitle] = useState('')
    const [showLineSpacing, setShowLineSpacing] = useState(false)

    const emojiRef = useRef(null)
    const linkRef = useRef(null)
    const lineSpacingRef = useRef(null)

    const schema = useMemo(() => buildSchema(), [])

    const { snippets, banks } = slash || {}
    const commands = useMemo(() => banks ? composeCommands(snippets, banks, t, !!accountId) : [],
        [accountId, banks, snippets, t])
    const commandRef = useRef(null)
    const pendingRef = useRef(null)
    const active = editorState && slashKey.getState(editorState)

    useLayoutEffect(() => {
        const previous = commandRef.current
        commandRef.current = { slash, commands, accountId, draftId, t }
        const view = viewRef.current
        if (view && slashKey.getState(view.state)
            && (!slash || previous.accountId !== accountId || previous.draftId !== draftId)) {
            setSlash(view, null)
        }
    }, [slash, commands, accountId, draftId, t])

    const chooseCommand = useCallback(async (view, item) => {
        const range = slashKey.getState(view.state)
        const context = commandRef.current
        if (!context.slash || !range || range.pending || view.composing || !view.editable) return
        const request = new AbortController()
        pendingRef.current = request
        const pending = { ...range, pending: true }
        setSlash(view, pending)
        // Any document/selection change replaces the plugin's range object.
        const current = () => !request.signal.aborted && !view.isDestroyed && !view.composing
            && commandRef.current.accountId === context.accountId && commandRef.current.draftId === context.draftId
            && commandRef.current.slash && slashKey.getState(view.state) === pending
        try {
            const entry = await context.slash.resolveCommand(item, request.signal)
            if (!current()) return
            if (!entry) return setSlash(view, null)
            if (item.kind === 'slots' && !entry.plainBody) {
                return setSlash(view, { ...range, error: context.t('No results found.') })
            }
            const content = commandDocument(schema, entry)
            const previous = item.kind === 'signature' && context.slash.signature
            insertComposeContent(view, range, content, item.kind, previous && commandDocument(schema, previous), {
                kind: item.kind, entry, htmlBody: serializeToHtml(schema, content),
            })
        } catch {
            if (current()) {
                const error = item.kind === 'slots' ? context.t('Could not load free slots.') : context.t('Could not insert text.')
                setSlash(view, { ...range, error })
            }
        } finally {
            if (pendingRef.current === request) pendingRef.current = null
        }
    }, [schema])

    useImperativeHandle(ref, () => ({
        insertSlots(text) {
            const view = viewRef.current
            const content = commandDocument(schema, { plainBody: text })
            insertComposeContent(view, view.state.selection, content, 'slots')
        },
    }), [schema])

    /* Bridge to an external toolbar (app ribbon / detached window top bar) */
    const editorCtx = useComposeEditorContext()

    /* Create editor view */
    useEffect(() => {
        if (!editorRef.current) return

        const normalizeHtml = (html) => serializeToHtml(schema, parseFromHtml(schema, html))
        const initialHtml = initialContentRef.current || ''
        const initialLineSpacing = lineSpacingValueRef.current
        const doc = initialHtml
            ? parseFromHtml(schema, initialHtml)
            : schema.node('doc', null, [schema.node('paragraph', { align: null, lineHeight: initialLineSpacing })])

        const quotes = quotedReplyPlugin()
        const state = EditorState.create({
            doc,
            plugins: [
                quotes,
                composeSlashPlugin({
                    enabled: () => commandRef.current.slash && !viewRef.current?.composing,
                    options: (query) => slashOptions(commandRef.current.commands, query),
                    choose: chooseCommand,
                    quoted: (state) => quotes.getState(state).decorations.find(state.selection.from, state.selection.to).length > 0,
                }),
                buildInputRules(schema),
                keymap({
                    'Mod-z': undo,
                    'Mod-y': redo,
                    'Mod-Shift-z': redo,
                    'Mod-b': toggleMark(schema.marks.strong),
                    'Mod-i': toggleMark(schema.marks.em),
                    'Mod-u': toggleMark(schema.marks.underline),
                    'Mod-Shift-s': toggleMark(schema.marks.strikethrough),
                    Enter: splitListItem(schema.nodes.list_item),
                    'Tab': sinkListItem(schema.nodes.list_item),
                    'Shift-Tab': liftListItem(schema.nodes.list_item),
                }),
                keymap(baseKeymap),
                history(),
                gapCursor(),
            ],
        })

        const view = new EditorView(editorRef.current, {
            state,
            // Each paragraph takes its direction from its own text (see
            // ComposeEditor.css), so English typed in an Arabic UI, or an
            // English quote, keeps its punctuation at the right end.
            attributes: () => ({
                dir: 'auto', role: 'textbox', 'aria-multiline': 'true', 'aria-label': commandRef.current.t('Message body'),
            }),
            clipboardParser: clipboardParser(schema),
            handlePaste: pasteLink,
            dispatchTransaction(tr) {
                const newState = view.state.apply(tr)
                if (!slashKey.getState(newState)?.pending) pendingRef.current?.abort()
                view.updateState(newState)
                setEditorState(newState)
                lastSelectionRef.current = {
                    from: newState.selection.from,
                    to: newState.selection.to,
                }
                if (tr.docChanged && onChangeRef.current) {
                    const html = serializeToHtml(schema, newState.doc)
                    lastHtmlRef.current = html
                    const command = tr.getMeta('composeCommand')
                    onChangeRef.current(html, normalizeHtml, command && {
                        ...command, plainBody: newState.doc.textBetween(0, newState.doc.content.size, '\n\n', '\n'),
                    })
                }
            },
        })

        viewRef.current = view
        setEditorState(state)
        lastHtmlRef.current = initialHtml
        lastSelectionRef.current = {
            from: state.selection.from,
            to: state.selection.to,
        }

        return () => {
            pendingRef.current?.abort()
            view.destroy()
            viewRef.current = null
        }
    }, [schema, chooseCommand])

    useEffect(() => {
        const view = viewRef.current
        if (!view) return

        const nextHtml = initialContent || ''
        if (nextHtml === lastHtmlRef.current) return

        const nextDoc = nextHtml
            ? parseFromHtml(schema, nextHtml)
            : schema.node('doc', null, [schema.node('paragraph', { align: null, lineHeight: lineSpacing })])

        const nextState = EditorState.create({
            doc: nextDoc,
            plugins: view.state.plugins,
        })

        view.updateState(nextState)
        setEditorState(nextState)
        lastSelectionRef.current = {
            from: nextState.selection.from,
            to: nextState.selection.to,
        }
        lastHtmlRef.current = nextHtml
    }, [initialContent, lineSpacing, schema])

    /* Close popups on outside click */
    useEffect(() => {
        const handleClick = (e) => {
            if (showEmoji && emojiRef.current && !emojiRef.current.contains(e.target)) {
                setShowEmoji(false)
            }
            if (showLink && linkRef.current && !linkRef.current.contains(e.target)) {
                setShowLink(false)
            }
            if (showLineSpacing && lineSpacingRef.current && !lineSpacingRef.current.contains(e.target)) {
                setShowLineSpacing(false)
            }
        }
        document.addEventListener('mousedown', handleClick)
        return () => document.removeEventListener('mousedown', handleClick)
    }, [showEmoji, showLink, showLineSpacing])

    /* ── Toolbar command helpers ── */
    const exec = useCallback((cmd) => {
        if (!viewRef.current) return
        cmd(viewRef.current.state, viewRef.current.dispatch, viewRef.current)
        viewRef.current.focus()
    }, [])

    const toggleMarkCmd = useCallback((markType) => {
        exec(toggleMark(markType))
    }, [exec])

    const isMarkActive = useCallback((markType) => {
        if (!editorState) return false
        return markActive(editorState, markType)
    }, [editorState])

    const applyMark = useCallback((markType, attrs) => {
        if (!viewRef.current) return
        const view = viewRef.current
        let workingState = view.state
        const savedSelection = lastSelectionRef.current

        if (!view.hasFocus() && savedSelection) {
            const maxPos = workingState.doc.content.size
            const from = Math.max(0, Math.min(savedSelection.from, maxPos))
            const to = Math.max(0, Math.min(savedSelection.to, maxPos))
            const tr = workingState.tr.setSelection(TextSelection.create(workingState.doc, from, to))
            view.dispatch(tr)
            workingState = view.state
        }

        const { from, to, empty } = workingState.selection
        const mark = markType.create(attrs)
        if (empty) {
            const stored = workingState.storedMarks || workingState.selection.$from.marks()
            const otherMarks = stored.filter((m) => m.type !== markType)
            view.dispatch(workingState.tr.setStoredMarks([...otherMarks, mark]))
        } else {
            view.dispatch(workingState.tr.removeMark(from, to, markType).addMark(from, to, mark))
        }
        view.focus()
    }, [])

    const handleFontFamily = useCallback((e) => {
        applyMark(schema.marks.fontFamily, { family: e.target.value })
    }, [schema, applyMark])

    const handleFontSize = useCallback((e) => {
        applyMark(schema.marks.fontSize, { size: e.target.value })
    }, [schema, applyMark])

    const handleTextColor = useCallback((e) => {
        applyMark(schema.marks.textColor, { color: e.target.value })
    }, [schema, applyMark])

    const handleHighlight = useCallback((e) => {
        applyMark(schema.marks.highlight, { color: e.target.value })
    }, [schema, applyMark])

    const insertTable = useCallback(() => {
        exec((state, dispatch) => {
            const { table, table_row, table_header, table_cell } = state.schema.nodes
            const header = table_row.create(null, [table_header.createAndFill(), table_header.createAndFill()])
            const row = table_row.create(null, [table_cell.createAndFill(), table_cell.createAndFill()])
            const transaction = state.tr.replaceSelectionWith(table.create(null, [header, row]))
            if (!transaction.docChanged) return false
            const start = transaction.mapping.map(state.selection.from, -1)
            dispatch(transaction.setSelection(TextSelection.findFrom(transaction.doc.resolve(start), 1, true)
                || transaction.selection).scrollIntoView())
            return true
        })
    }, [exec])

    const handleAlignment = useCallback((align) => {
        exec((state, dispatch) => setAlignment(state, dispatch, align))
    }, [exec])

    const handleEmoji = useCallback((emoji) => {
        if (!viewRef.current) return
        const view = viewRef.current
        const tr = view.state.tr.insertText(emoji)
        view.dispatch(tr)
        view.focus()
        setShowEmoji(false)
    }, [])

    const handleInsertLink = useCallback(() => {
        if (!viewRef.current || !linkUrl.trim()) return
        const view = viewRef.current
        const { from, to, empty } = view.state.selection
        const mark = schema.marks.link.create({ href: linkUrl, title: linkTitle || null })
        if (empty) {
            const text = linkTitle || linkUrl
            const node = schema.text(text, [mark])
            view.dispatch(view.state.tr.replaceSelectionWith(node, false))
        } else {
            view.dispatch(view.state.tr.addMark(from, to, mark))
        }
        view.focus()
        setShowLink(false)
        setLinkUrl('')
        setLinkTitle('')
    }, [schema, linkUrl, linkTitle])

    const handleLineSpacing = useCallback((value) => {
        exec((state, dispatch) => setLineSpacing(state, dispatch, value))
        setShowLineSpacing(false)
    }, [exec])

    const handleInsertImage = useCallback(() => {
        const view = viewRef.current
        if (!view) return

        const input = document.createElement('input')
        input.type = 'file'
        input.accept = 'image/*'
        input.multiple = true
        input.onchange = async () => {
            const files = Array.from(input.files || [])
            if (files.length === 0) return

            const inlineImages = onInlineImageFilesSelected
                ? await onInlineImageFilesSelected(files)
                : await Promise.all(files.map(async (file) => ({
                    src: await readFileAsDataUrl(file),
                    alt: file.name || null,
                })))

            const validImages = (inlineImages || []).filter((image) => image?.src)
            if (validImages.length === 0) return

            validImages.forEach((image, index) => {
                const node = view.state.schema.nodes.image.create({
                    src: image.src,
                    alt: image.alt || null,
                    title: image.title || null,
                    width: image.width || null,
                    height: image.height || null,
                })
                view.dispatch(view.state.tr.replaceSelectionWith(node))
                if (index < validImages.length - 1) {
                    view.dispatch(view.state.tr.insertText('\n'))
                }
            })
            view.focus()
        }
        input.click()
    }, [onInlineImageFilesSelected])

    /* Public method for parent components */
    const getHtml = useCallback(() => {
        if (!viewRef.current) return ''
        return serializeToHtml(schema, viewRef.current.state.doc)
    }, [schema])

    // Expose getHtml via ref-like pattern
    useEffect(() => {
        if (editorRef.current) {
            editorRef.current.__getHtml = getHtml
        }
    }, [getHtml])

    const currentFontFamily = editorState ? (getMarkAttr(editorState, schema.marks.fontFamily, 'family') || 'sans-serif') : 'sans-serif'
    const currentFontSize = editorState ? (getMarkAttr(editorState, schema.marks.fontSize, 'size') || '14px') : '14px'
    const currentTextColor = editorState ? (getMarkAttr(editorState, schema.marks.textColor, 'color') || '#000000') : '#000000'
    const currentHighlight = editorState ? (getMarkAttr(editorState, schema.marks.highlight, 'color') || '#ffff00') : '#ffff00'
    const currentLineSpacing = editorState ? (getParagraphAttr(editorState, 'lineHeight') || lineSpacing) : lineSpacing

    /* ── External controller: imperative command API for a detached toolbar ── */
    const controller = useMemo(() => ({
        focus: () => viewRef.current?.focus(),
        undo: () => exec(undo),
        redo: () => exec(redo),
        setFontFamily: (family) => applyMark(schema.marks.fontFamily, { family }),
        setFontSize: (size) => applyMark(schema.marks.fontSize, { size }),
        setTextColor: (color) => applyMark(schema.marks.textColor, { color }),
        setHighlight: (color) => applyMark(schema.marks.highlight, { color }),
        toggleBold: () => toggleMarkCmd(schema.marks.strong),
        toggleItalic: () => toggleMarkCmd(schema.marks.em),
        toggleUnderline: () => toggleMarkCmd(schema.marks.underline),
        toggleStrike: () => toggleMarkCmd(schema.marks.strikethrough),
        toggleSubscript: () => toggleMarkCmd(schema.marks.subscript),
        toggleSuperscript: () => toggleMarkCmd(schema.marks.superscript),
        align: (value) => handleAlignment(value),
        orderedList: () => exec(wrapInList(schema.nodes.ordered_list)),
        bulletList: () => exec(wrapInList(schema.nodes.bullet_list)),
        outdent: () => exec(liftListItem(schema.nodes.list_item)),
        indent: () => exec(sinkListItem(schema.nodes.list_item)),
        blockquote: () => exec(wrapIn(schema.nodes.blockquote)),
        isLinkActive: () => {
            const view = viewRef.current
            return view ? markActive(view.state, schema.marks.link) : false
        },
        removeLink: () => exec(toggleMark(schema.marks.link)),
        insertLink: (url, title) => {
            if (!viewRef.current || !url?.trim()) return
            const view = viewRef.current
            const { from, to, empty } = view.state.selection
            const mark = schema.marks.link.create({ href: url, title: title || null })
            if (empty) {
                const node = schema.text(title || url, [mark])
                view.dispatch(view.state.tr.replaceSelectionWith(node, false))
            } else {
                view.dispatch(view.state.tr.addMark(from, to, mark))
            }
            view.focus()
        },
        insertEmoji: (emoji) => {
            if (!viewRef.current) return
            const view = viewRef.current
            view.dispatch(view.state.tr.insertText(emoji))
            view.focus()
        },
        clearFormatting: () => exec(clearFormatting),
        changeCase: () => exec(changeCaseCommand),
        setLineSpacing: (value) => exec((state, dispatch) => setLineSpacing(state, dispatch, value)),
        insertImage: () => handleInsertImage(),
    }), [applyMark, exec, handleAlignment, handleInsertImage, schema, toggleMarkCmd])

    /* Snapshot of the current formatting state for external toolbar rendering */
    const snapshot = useMemo(() => ({
        fontFamily: currentFontFamily,
        fontSize: currentFontSize,
        textColor: currentTextColor,
        highlight: currentHighlight,
        lineSpacing: currentLineSpacing,
        active: {
            strong: isMarkActive(schema.marks.strong),
            em: isMarkActive(schema.marks.em),
            underline: isMarkActive(schema.marks.underline),
            strikethrough: isMarkActive(schema.marks.strikethrough),
            subscript: isMarkActive(schema.marks.subscript),
            superscript: isMarkActive(schema.marks.superscript),
            link: isMarkActive(schema.marks.link),
        },
    }), [currentFontFamily, currentFontSize, currentTextColor, currentHighlight, currentLineSpacing, isMarkActive, schema])

    // Pull the stable callbacks out so these effects don't re-run every time the
    // context value changes (it changes on every snapshot push).
    const registerController = editorCtx?.registerController
    const unregisterController = editorCtx?.unregisterController
    const updateSnapshot = editorCtx?.updateSnapshot
    const focusController = editorCtx?.focusController

    /* Register/unregister the controller with the shared context */
    useEffect(() => {
        if (!registerController || !unregisterController) return undefined
        registerController(controller)
        return () => unregisterController(controller)
    }, [registerController, unregisterController, controller])

    /* Keep the external toolbar's snapshot in sync with the editor state */
    useEffect(() => {
        if (!updateSnapshot) return
        updateSnapshot(controller, snapshot)
    }, [controller, updateSnapshot, snapshot])

    return (
        <div className="compose-editor">
            {toolbarVisible && (
                <div className="ce-toolbar">
                {/* Undo / Redo */}
                <div className="ce-toolbar-group">
                    <button type="button" onClick={() => exec(undo)} title={t('Undo')}><ComposeIcon name="undo" /></button>
                    <button type="button" onClick={() => exec(redo)} title={t('Redo')}><ComposeIcon name="redo" /></button>
                </div>

                {/* Font family */}
                <div className="ce-toolbar-group">
                    <select value={currentFontFamily} onChange={handleFontFamily} title={t('Font Family')}>
                        <option value="sans-serif">{t('Sans Serif')}</option>
                        <option value="Arial, sans-serif">{t('Arial')}</option>
                        <option value="'Aptos', sans-serif">{t('Aptos')}</option>
                        <option value="'Georgia', serif">{t('Georgia')}</option>
                        <option value="'Times New Roman', serif">{t('Times New Roman')}</option>
                        <option value="'Courier New', monospace">{t('Courier New')}</option>
                        <option value="'Verdana', sans-serif">{t('Verdana')}</option>
                        <option value="'Trebuchet MS', sans-serif">{t('Trebuchet MS')}</option>
                    </select>
                </div>

                {/* Font size */}
                <div className="ce-toolbar-group">
                    <select value={currentFontSize} onChange={handleFontSize} title={t('Font Size')}>
                        <option value="10px">10</option>
                        <option value="11px">11</option>
                        <option value="12px">12</option>
                        <option value="13px">13</option>
                        <option value="14px">14</option>
                        <option value="16px">16</option>
                        <option value="18px">18</option>
                        <option value="20px">20</option>
                        <option value="24px">24</option>
                        <option value="28px">28</option>
                        <option value="32px">32</option>
                        <option value="36px">36</option>
                    </select>
                </div>

                {/* Bold, Italic, Underline, Strikethrough */}
                <div className="ce-toolbar-group">
                    <button type="button"
                        className={isMarkActive(schema.marks.strong) ? 'active' : ''}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => toggleMarkCmd(schema.marks.strong)}
                        title={t('Bold')}
                    ><ComposeIcon name="bold" /></button>
                    <button type="button"
                        className={isMarkActive(schema.marks.em) ? 'active' : ''}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => toggleMarkCmd(schema.marks.em)}
                        title={t('Italic')}
                    ><ComposeIcon name="italic" /></button>
                    <button type="button"
                        className={isMarkActive(schema.marks.underline) ? 'active' : ''}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => toggleMarkCmd(schema.marks.underline)}
                        title={t('Underline')}
                    ><ComposeIcon name="underline" /></button>
                    <button type="button"
                        className={isMarkActive(schema.marks.strikethrough) ? 'active' : ''}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => toggleMarkCmd(schema.marks.strikethrough)}
                        title={t('Strikethrough')}
                    ><ComposeIcon name="strike" /></button>
                </div>

                {/* Text color & Highlight */}
                <div className="ce-toolbar-group">
                    <label className="ce-color-wrap" title={t('Text Color')}>
                        <ComposeIcon name="textColor" swatch={currentTextColor} />
                        <input type="color" value={currentTextColor} onChange={handleTextColor} aria-label={t('Text Color')} />
                    </label>
                    <label className="ce-color-wrap" title={t('Highlight Color')}>
                        <ComposeIcon name="highlight" swatch={currentHighlight} />
                        <input type="color" value={currentHighlight} onChange={handleHighlight} aria-label={t('Highlight Color')} />
                    </label>
                </div>

                <div className="ce-toolbar-group">
                    <select
                        aria-label={t('Apply block style')}
                        value=""
                        onChange={(e) => {
                            const style = e.target.value
                            if (style === 'paragraph' || style === 'code_block') {
                                exec(setBlockType(schema.nodes[style]))
                            } else if (style) {
                                exec(setBlockType(schema.nodes.heading, { level: Number(style) }))
                            }
                        }}
                    >
                        <option value="" disabled>{t('Block style')}</option>
                        <option value="paragraph">{t('Paragraph')}</option>
                        {[1, 2, 3, 4, 5, 6].map((level) => (
                            <option key={level} value={level}>{t('Heading {{level}}', { level })}</option>
                        ))}
                        <option value="code_block">{t('Code block')}</option>
                    </select>
                    <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={insertTable}>
                        {t('Insert table')}
                    </button>
                </div>

                {/* Alignment */}
                <div className="ce-toolbar-group">
                    <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => handleAlignment('left')} title={t('Align Left')}><ComposeIcon name="alignLeft" /></button>
                    <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => handleAlignment('center')} title={t('Center')}><ComposeIcon name="alignCenter" /></button>
                    <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => handleAlignment('right')} title={t('Align Right')}><ComposeIcon name="alignRight" /></button>
                    <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => handleAlignment('justify')} title={t('Justify')}>{t('Justify')}</button>
                </div>

                {/* Lists */}
                <div className="ce-toolbar-group">
                    <button type="button"
                        onClick={() => exec(wrapInList(schema.nodes.ordered_list))}
                        onMouseDown={(e) => e.preventDefault()}
                        title={t('Numbered List')}
                    ><ComposeIcon name="numberedList" /></button>
                    <button type="button"
                        onClick={() => exec(wrapInList(schema.nodes.bullet_list))}
                        onMouseDown={(e) => e.preventDefault()}
                        title={t('Bullet List')}
                    ><ComposeIcon name="bulletList" /></button>
                </div>

                {/* Indent */}
                <div className="ce-toolbar-group">
                    <button type="button"
                        onClick={() => exec(liftListItem(schema.nodes.list_item))}
                        onMouseDown={(e) => e.preventDefault()}
                        title={t('Decrease Indent')}
                    ><ComposeIcon name="outdent" /></button>
                    <button type="button"
                        onClick={() => exec(sinkListItem(schema.nodes.list_item))}
                        onMouseDown={(e) => e.preventDefault()}
                        title={t('Increase Indent')}
                    ><ComposeIcon name="indent" /></button>
                </div>

                {/* Blockquote */}
                <div className="ce-toolbar-group">
                    <button type="button"
                        onClick={() => exec(wrapIn(schema.nodes.blockquote))}
                        onMouseDown={(e) => e.preventDefault()}
                        title={t('Quote')}
                    ><ComposeIcon name="quote" /></button>
                </div>

                {/* Link */}
                <div className="ce-toolbar-group" style={{ position: 'relative' }} ref={linkRef}>
                    <button type="button"
                        className={isMarkActive(schema.marks.link) ? 'active' : ''}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                            if (isMarkActive(schema.marks.link)) {
                                exec(toggleMark(schema.marks.link))
                            } else {
                                setShowLink(!showLink)
                            }
                        }}
                        title={t('Insert Link')}
                    ><ComposeIcon name="link" /></button>
                    {showLink && (
                        <div className="ce-link-dialog">
                            <input
                                type="url"
                                placeholder={t('https://example.com')}
                                value={linkUrl}
                                onChange={(e) => setLinkUrl(e.target.value)}
                                onKeyDown={(e) => e.key === 'Enter' && handleInsertLink()}
                                autoFocus
                            />
                            <input
                                type="text"
                                placeholder={t('Link title (optional)')}
                                value={linkTitle}
                                onChange={(e) => setLinkTitle(e.target.value)}
                                onKeyDown={(e) => e.key === 'Enter' && handleInsertLink()}
                            />
                            <div className="ce-link-dialog-actions">
                                <button type="button" onClick={() => setShowLink(false)}>{t('Cancel')}</button>
                                <button type="button" className="primary" onClick={handleInsertLink}>{t('Add')}</button>
                            </div>
                        </div>
                    )}
                </div>

                {/* Emoji */}
                <div className="ce-toolbar-group" style={{ position: 'relative' }} ref={emojiRef}>
                    <button type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => setShowEmoji(!showEmoji)}
                        title={t('Emoji')}
                    ><ComposeIcon name="emoji" /></button>
                    {showEmoji && (
                        <div className="ce-emoji-popup">
                            {EMOJIS.map((emoji) => (
                                <button key={emoji} type="button" onClick={() => handleEmoji(emoji)}>
                                    {emoji}
                                </button>
                            ))}
                        </div>
                    )}
                </div>

                {/* Clear formatting */}
                <div className="ce-toolbar-group">
                    <button type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => exec(clearFormatting)}
                        title={t('Clear Formatting')}
                    ><ComposeIcon name="clear" /></button>
                </div>

                {/* Case change */}
                <div className="ce-toolbar-group">
                    <button type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => exec(changeCaseCommand)}
                        title={t('Change Case')}
                    ><ComposeIcon name="changeCase" /></button>
                </div>

                {/* Line spacing */}
                <div className="ce-toolbar-group" style={{ position: 'relative' }} ref={lineSpacingRef}>
                    <button type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => setShowLineSpacing(!showLineSpacing)}
                        title={t('Line Spacing')}
                    ><ComposeIcon name="lineSpacing" /></button>
                    {showLineSpacing && (
                        <div className="ce-linespacing-popup">
                            {['1.0', '1.15', '1.4', '1.6', '2.0', '2.5', '3.0'].map((s) => (
                                <button
                                    key={s}
                                    type="button"
                                    className={currentLineSpacing === s ? 'active' : ''}
                                    onClick={() => handleLineSpacing(s)}
                                >{s}</button>
                            ))}
                        </div>
                    )}
                </div>

                {/* Sub / Superscript */}
                <div className="ce-toolbar-group">
                    <button type="button"
                        className={isMarkActive(schema.marks.subscript) ? 'active' : ''}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => toggleMarkCmd(schema.marks.subscript)}
                        title={t('Subscript')}
                    ><ComposeIcon name="subscript" /></button>
                    <button type="button"
                        className={isMarkActive(schema.marks.superscript) ? 'active' : ''}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => toggleMarkCmd(schema.marks.superscript)}
                        title={t('Superscript')}
                    ><ComposeIcon name="superscript" /></button>
                </div>

                {/* Insert image */}
                <div className="ce-toolbar-group">
                    <button type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={handleInsertImage}
                        title={t('Insert Image')}
                    ><ComposeIcon name="image" /></button>
                </div>
                </div>
            )}

            {active && slash && viewRef.current && (
                <ComposeSlashMenu view={viewRef.current} active={active}
                    items={slashOptions(commands, active.query)} onChoose={chooseCommand} />
            )}
            {/* Editor area */}
            <div
                className="ce-editor-area"
                style={{ lineHeight: currentLineSpacing }}
                onFocus={() => focusController?.(controller)}
                onClick={() => viewRef.current?.focus()}
            >
                <div ref={editorRef} />
            </div>
        </div>
    )
}

/* Export helper for parent to extract HTML */
export function getEditorHtml(editorElementRef) {
    return editorElementRef?.current?.__getHtml?.() || ''
}
