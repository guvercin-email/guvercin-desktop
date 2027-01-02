import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getSearchSuggestions, parseSearchQuery } from '../utils/searchQuery.js'
import './SearchQueryBar.css'

// Custom palettes can override either half of a color pair. Prefer the
// normal surface, falling back to another complete theme pair if needed.
function luminance(color) {
    const hex = /^#([a-f0-9]{3}|[a-f0-9]{6})$/i.exec(color)
    const rgb = /^rgb\(\s*(\d+)[, ]+\s*(\d+)[, ]+\s*(\d+)\s*\)$/i.exec(color)
    if (!hex && !rgb) return null
    const channels = hex
        ? (hex[1].length === 3 ? [...hex[1]].map(c => c + c) : hex[1].match(/../g)).map(c => parseInt(c, 16))
        : rgb.slice(1).map(Number)
    const [r, g, b] = channels.map(channel => {
        const n = channel / 255
        return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function useSearchPalette() {
    const [palette, setPalette] = useState('surface')
    useLayoutEffect(() => {
        const root = document.documentElement
        function sync() {
            const style = getComputedStyle(root)
            const lightness = token => luminance(style.getPropertyValue(token).trim())
            function readable(text, background) {
                const a = lightness(text)
                const b = lightness(background)
                return a !== null && b !== null && (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 4.5
            }
            if (readable('--c-text-1', '--c-surface-2')) setPalette('surface')
            else if (readable('--c-button-inverse-text', '--c-button-inverse-bg')) setPalette('inverse')
            else if (readable('--c-primary-contrast', '--c-primary')) setPalette('primary')
            else setPalette('surface')
        }
        sync()
        const observer = new MutationObserver(sync)
        observer.observe(root, { attributeFilter: ['style', 'data-theme'] })
        return () => observer.disconnect()
    }, [])
    return palette
}

function diagnosticLabel(code, t) {
    switch (code) {
        case 'unclosedQuote': return t('Close the quotation mark.')
        case 'invalidDate': return t('Enter a valid date in YYYY-MM-DD format.')
        case 'invalidSize': return t('Enter a positive size in bytes, k, m or g.')
        case 'invalidValue': return t('Choose a supported filter value.')
        case 'tooManyTokens': return t('Use at most 64 search terms and operators.')
        case 'missingTerm': return t('Add a search term.')
        default: return t('Enter a filter value.')
    }
}

// Remove a whole condition, including its unary NOTs and one adjoining
// connector if needed. Never reserialize the untouched parts of the query.
function removalRange({ tokens }, index) {
    let left = index
    let right = index
    while (tokens[left - 1]?.kind === 'logic' && tokens[left - 1].value === 'NOT') left--
    const before = tokens[left - 1]
    const after = tokens[right + 1]
    const prev = before?.kind === 'logic' && before.value
    const next = after?.kind === 'logic' && after.value
    if (next === 'AND') right++
    else if (prev === 'AND') left--
    else if (next === 'OR' && (!before || prev === 'OR')) right++
    else if (prev === 'OR' && !after) left--
    if (tokens[right + 1]) return [tokens[left].start, tokens[right + 1].start]
    return [tokens[left - 1]?.end ?? 0, tokens[right].end]
}

/**
 * value/onChange edit the exact raw string. onSearch receives the validated
 * parseSearchQuery result, including payload, postFilter and positiveTerms.
 */
export default function SearchQueryBar({
    value, defaultValue = '', onChange, onSearch, onEscape, contacts, folders, focusShortcut = true, dir,
}) {
    const { t } = useTranslation()
    const palette = useSearchPalette()
    const id = useId()
    const input = useRef(null)
    const list = useRef(null)
    const pendingCaret = useRef(null)
    const [draft, setDraft] = useState(defaultValue)
    const raw = value ?? draft
    const [caret, setCaret] = useState(raw.length)
    const [open, setOpen] = useState(false)
    const [active, setActive] = useState(-1)
    const [composing, setComposing] = useState(false)
    const query = useMemo(() => parseSearchQuery(raw), [raw])
    const suggestions = useMemo(() => composing ? [] : getSearchSuggestions(query, Math.min(caret, raw.length),
        { contacts, folders }), [composing, query, raw, caret, contacts, folders])
    const expanded = open && suggestions.length > 0
    const selected = expanded ? suggestions[active] : null
    const error = composing ? null : query.diagnostics.find(d => d.start <= caret && caret <= d.end) ?? query.diagnostics[0]

    useEffect(() => {
        if (!focusShortcut) return
        function focusSearch(event) {
            if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey
                || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'f') return
            event.preventDefault()
            input.current.focus()
            input.current.select()
        }
        document.addEventListener('keydown', focusSearch)
        return () => document.removeEventListener('keydown', focusSearch)
    }, [focusShortcut])

    useLayoutEffect(() => {
        if (pendingCaret.current === null) return
        const pos = pendingCaret.current
        pendingCaret.current = null
        input.current.setSelectionRange(pos, pos)
    }, [raw])

    useEffect(() => {
        if (selected) list.current?.children[active]?.scrollIntoView?.({ block: 'nearest' })
    }, [active, selected])

    function updateCaret(pos, show) {
        setCaret(pos)
        setActive(-1)
        setOpen(show)
    }

    function change(next, pos, show) {
        if (value === undefined) setDraft(next)
        onChange?.(next)
        updateCaret(pos, show)
    }

    function replace(start, end, text, show) {
        input.current.focus()
        pendingCaret.current = start + text.length
        change(raw.slice(0, start) + text + raw.slice(end), pendingCaret.current, show)
    }

    function accept({ start, end, text, complete }) {
        const space = complete && end === raw.length ? ' ' : ''
        replace(start, end, text + space, !complete)
    }

    function selectRange(start, end) {
        input.current.focus()
        input.current.setSelectionRange(start, end)
        updateCaret(end, false)
    }

    function submit() {
        if (composing) return
        setOpen(false)
        if (error) selectRange(error.start, error.end)
        else onSearch?.(query)
    }

    function keyDown(event) {
        if (composing || event.nativeEvent.isComposing || event.keyCode === 229) return
        const { key } = event
        if (key === 'Escape') {
            if (!expanded && !onEscape) return
            event.stopPropagation()
            event.preventDefault()
            if (expanded) updateCaret(caret, false)
            else onEscape()
        } else if ((key === 'ArrowDown' || key === 'ArrowUp') && suggestions.length) {
            event.preventDefault()
            setOpen(true)
            const delta = key === 'ArrowDown' ? 1 : -1
            const count = suggestions.length
            setActive(selected ? (active + delta + count) % count : delta > 0 ? 0 : count - 1)
        } else if (key === 'Enter' || (key === 'Tab' && !event.shiftKey && selected)) {
            event.preventDefault()
            if (selected) accept(selected)
            else submit()
        }
    }

    const label = t('Search mail')
    return (
        <div className="search-query-bar" data-palette={palette} role="search" aria-label={label} dir={dir}>
            <div className="search-query-bar__field">
                {!composing && query.tokens.map((token, index) => {
                    if (token.kind !== 'operator' || token.error) return null
                    const source = raw.slice(token.start, token.end)
                    const text = token.negated === source.startsWith('-') ? source : 'NOT ' + source
                    return (
                        <span key={token.start} className="search-query-bar__chip">
                            <button type="button" aria-label={t('Edit') + ' ' + text}
                                onClick={() => selectRange(token.valueStart, token.valueEnd)}>
                                <bdi dir="ltr">{text}</bdi>
                            </button>
                            <button type="button" aria-label={t('Remove') + ' ' + text}
                                onClick={() => replace(...removalRange(query, index), '', false)}>×</button>
                        </span>
                    )
                })}
                <input ref={input} role="combobox" type="text" dir="auto" autoComplete="off" spellCheck={false}
                    aria-label={label} placeholder={label} value={raw}
                    aria-autocomplete="list" aria-expanded={expanded}
                    aria-controls={expanded ? id + '-list' : undefined}
                    aria-activedescendant={selected ? id + '-' + active : undefined}
                    aria-invalid={Boolean(error)} aria-describedby={error ? id + '-error' : undefined}
                    onFocus={e => updateCaret(e.target.selectionStart, true)}
                    onClick={e => updateCaret(e.target.selectionStart, true)}
                    onBlur={() => updateCaret(caret, false)}
                    onSelect={e => {
                        if (e.target.selectionStart === e.target.selectionEnd && caret !== e.target.selectionStart) {
                            updateCaret(e.target.selectionStart, true)
                        }
                    }}
                    onCompositionStart={() => setComposing(true)}
                    onCompositionEnd={e => {
                        setComposing(false)
                        updateCaret(e.target.selectionStart, true)
                    }}
                    onChange={e => change(e.target.value, e.target.selectionStart, true)}
                    onKeyDown={keyDown} />
                <button type="button" className="search-query-bar__submit" onClick={submit}>{t('Search')}</button>
            </div>
            {error && (
                <div id={id + '-error'} role="status" className="search-query-bar__error">
                    <bdi>{raw.slice(error.start, error.end)}</bdi> {diagnosticLabel(error.code, t)}
                </div>
            )}
            {expanded && (
                <ul ref={list} role="listbox" id={id + '-list'} aria-label={t('Search suggestions')}>
                    {suggestions.map((option, i) => (
                        <li key={option.text} id={id + '-' + i} role="option" aria-selected={i === active}
                            onMouseDown={e => e.preventDefault()} onClick={() => accept(option)}>
                            <bdi dir="ltr">{option.text}</bdi>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    )
}
