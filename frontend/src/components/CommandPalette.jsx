import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { foldSearchText } from '../utils/searchText.js'
import './CommandPalette.css'

// Never retain mailbox paths, positional folder IDs, labels or search text.
const RECENT_COMMANDS = new Set([
    'compose', 'search', 'section-mail', 'section-calendar', 'section-contacts',
    'section-todo', 'subscriptions', 'theme', 'refresh',
])

function matchesQuery(action, normalizedQuery) {
    if (!normalizedQuery) return true
    const haystack = foldSearchText([
        action.label,
        action.category,
        ...(Array.isArray(action.keywords) ? action.keywords : []),
    ]
        .filter(Boolean)
        .join(' '))

    const tokens = normalizedQuery.split(/\s+/).filter(Boolean)
    return tokens.every((token) => haystack.includes(token))
}

export default function CommandPalette({ isOpen, onClose, actions = [] }) {
    const { t } = useTranslation()
    const [query, setQuery] = useState('')
    const [recentIds, setRecentIds] = useState([])
    const [activeIndex, setActiveIndex] = useState(0)
    const inputRef = useRef(null)
    const listRef = useRef(null)

    const search = query.trim()
    const filteredActions = useMemo(() => {
        if (search) {
            const normalized = foldSearchText(search)
            return actions.filter((action) => matchesQuery(action, normalized))
        }
        const recent = recentIds.map((id) => actions.find((action) => action.id === id)).filter(Boolean)
        return [...recent, ...actions.filter((action) => !recentIds.includes(action.id))]
    }, [actions, search, recentIds])

    useEffect(() => {
        if (!isOpen) return
        setQuery('')
        setActiveIndex(0)
        const frame = requestAnimationFrame(() => {
            inputRef.current?.focus()
        })
        return () => cancelAnimationFrame(frame)
    }, [isOpen])

    useEffect(() => {
        setActiveIndex(0)
    }, [query])

    useEffect(() => {
        if (!isOpen || !listRef.current) return
        const activeEl = listRef.current.querySelector('[data-active="true"]')
        if (activeEl && typeof activeEl.scrollIntoView === 'function') {
            activeEl.scrollIntoView({ block: 'nearest' })
        }
    }, [activeIndex, isOpen])

    if (!isOpen) return null

    const safeIndex = filteredActions.length > 0
        ? Math.min(activeIndex, filteredActions.length - 1)
        : -1

    const executeAction = (action) => {
        if (!action) return
        const { id } = action
        if (RECENT_COMMANDS.has(id)) {
            setRecentIds((prev) => [id, ...prev.filter((previousId) => previousId !== id)].slice(0, 3))
        }
        onClose()
        action.onSelect?.()
    }

    const handleKeyDown = (event) => {
        if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            onClose()
            return
        }
        if (event.key === 'ArrowDown') {
            event.preventDefault()
            if (filteredActions.length > 0) {
                setActiveIndex((prev) => (prev + 1) % filteredActions.length)
            }
            return
        }
        if (event.key === 'ArrowUp') {
            event.preventDefault()
            if (filteredActions.length > 0) {
                setActiveIndex((prev) => (prev - 1 + filteredActions.length) % filteredActions.length)
            }
            return
        }
        if (event.key === 'Enter') {
            event.preventDefault()
            if (safeIndex >= 0 && filteredActions[safeIndex]) {
                executeAction(filteredActions[safeIndex])
            }
        }
    }

    const activeOptionId = safeIndex >= 0 && filteredActions[safeIndex]
        ? `cmd-palette-option-${filteredActions[safeIndex].id}`
        : undefined

    return (
        <div
            className="cmd-palette-backdrop"
            role="presentation"
            onMouseDown={(event) => {
                if (event.target === event.currentTarget) onClose()
            }}
        >
            <div
                className="cmd-palette-dialog"
                role="dialog"
                aria-modal="true"
                aria-label={t('Command Palette')}
                onKeyDown={handleKeyDown}
            >
                <div className="cmd-palette-header">
                    <span className="cmd-palette-search-icon" aria-hidden="true">⌘</span>
                    <input
                        ref={inputRef}
                        type="text"
                        className="cmd-palette-input"
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                        placeholder={t('Type a command or search...')}
                        aria-label={t('Type a command or search...')}
                        role="combobox"
                        aria-expanded="true"
                        aria-autocomplete="list"
                        aria-controls="cmd-palette-listbox"
                        aria-activedescendant={activeOptionId}
                    />
                    <kbd className="cmd-palette-kbd">Esc</kbd>
                </div>

                <div
                    ref={listRef}
                    id="cmd-palette-listbox"
                    className="cmd-palette-list"
                    role="listbox"
                >
                    {filteredActions.length === 0 ? (
                        <div className="cmd-palette-empty">
                            {t('No matching commands')}
                        </div>
                    ) : (
                        filteredActions.map((action, index) => {
                            const isActive = index === safeIndex
                            return (
                                <button
                                    key={action.id}
                                    id={`cmd-palette-option-${action.id}`}
                                    type="button"
                                    role="option"
                                    aria-selected={isActive}
                                    data-active={isActive ? 'true' : 'false'}
                                    className={`cmd-palette-item${isActive ? ' is-active' : ''}`}
                                    onMouseEnter={() => setActiveIndex(index)}
                                    onClick={() => executeAction(action)}
                                >
                                    <span className="cmd-palette-item-main">
                                        {action.icon && (
                                            <span className="cmd-palette-item-icon" aria-hidden="true">
                                                {action.icon}
                                            </span>
                                        )}
                                        <span className="cmd-palette-item-label">{action.label}</span>
                                    </span>
                                    <span className="cmd-palette-item-meta">
                                        {!search && recentIds.includes(action.id) && (
                                            <span className="cmd-palette-item-category" style={{ color: 'inherit' }}>{t('Recently used')}</span>
                                        )}
                                        {action.category && (
                                            <span className="cmd-palette-item-category">{action.category}</span>
                                        )}
                                        {action.shortcut && (
                                            <kbd className="cmd-palette-kbd">{action.shortcut}</kbd>
                                        )}
                                    </span>
                                </button>
                            )
                        })
                    )}
                </div>
            </div>
        </div>
    )
}
