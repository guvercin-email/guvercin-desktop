import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { buildPaletteIndex, searchCommandPalette } from '../utils/commandPaletteV2.js'
import { createFocusTrap } from '../utils/focusTrap.js'
import './CommandPaletteV2.css'

// Only stable, account-independent command IDs may be remembered. In
// particular a positional folder ID could point somewhere else on reopen.
const RECENT_COMMANDS = new Set([
    'compose', 'search', 'section-mail', 'section-calendar', 'section-contacts',
    'section-todo', 'subscriptions', 'theme', 'refresh',
])

/**
 * Pass the dashboard's actions or a commands array, plus local mail, events,
 * contacts, tasks and smartViews. An item's own onSelect takes precedence over
 * onSelect({ kind, key, source, title, snippet, score }) for opening records.
 */
export default function CommandPaletteV2(props) {
    return <AccountPalette key={props.accountId} {...props} />
}

function AccountPalette({ isOpen, ...props }) {
    const [recentIds, setRecentIds] = useState([])
    function remember(id) {
        if (RECENT_COMMANDS.has(id)) {
            setRecentIds((ids) => [id, ...ids.filter((previous) => previous !== id)].slice(0, 3))
        }
    }
    return isOpen && <PaletteDialog {...props} recentIds={recentIds} remember={remember} />
}

function PaletteDialog({
    accountId, mail, events, contacts, tasks, smartViews, actions, commands = actions,
    recentIds, remember, limit, onClose, onSelect,
}) {
    const { t } = useTranslation()
    const dialogRef = useRef(null)
    const listId = useId()
    const [query, setQuery] = useState('')
    const [activeIndex, setActiveIndex] = useState(0)

    const commandsOnly = query.trimStart().startsWith('>')
    const searchRecords = !commandsOnly && !!query.trim()
    const records = useMemo(() => searchRecords
        ? buildPaletteIndex({ accountId, mail, events, contacts, tasks, smartViews })
        : null, [searchRecords, accountId, mail, events, contacts, tasks, smartViews])
    const commandRows = useMemo(() => buildPaletteIndex({ accountId, commands }).commands, [accountId, commands])
    const sections = useMemo(() => searchCommandPalette({ ...records, commands: commandRows }, query, { recentIds, limit }),
        [records, commandRows, query, recentIds, limit])
    const items = sections.flatMap((section) => section.items)
    const active = Math.min(activeIndex, items.length - 1)
    const optionId = (position) => `${listId}-option-${position}`
    const labels = {
        recent: t('Recently used'),
        quickJumps: t('Quick jumps'),
        mail: t('Mail'),
        calendar: t('Calendar'),
        contacts: t('Contacts'),
        tasks: t('Tasks'),
        smartViews: t('Smart Views'),
        commands: t('Commands'),
    }

    useLayoutEffect(() => createFocusTrap(dialogRef.current), [])
    useLayoutEffect(() => {
        dialogRef.current.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' })
    }, [active, sections])

    function select(item) {
        if (!item) return
        if (item.kind === 'commands') remember(item.key)
        onClose()
        if (typeof item.source.onSelect === 'function') item.source.onSelect()
        else onSelect?.(item)
    }

    function handleKeyDown(event) {
        if (event.nativeEvent.isComposing || event.keyCode === 229 || event.defaultPrevented) return
        if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            if (!event.repeat) onClose()
            return
        }
        if (event.target.getAttribute('role') !== 'combobox'
            || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter'].includes(event.key)) return
        event.preventDefault()
        event.stopPropagation()
        if (!items.length) return
        switch (event.key) {
            case 'ArrowDown': setActiveIndex((active + 1) % items.length); break
            case 'ArrowUp': setActiveIndex((active + items.length - 1) % items.length); break
            case 'Home': setActiveIndex(0); break
            case 'End': setActiveIndex(items.length - 1); break
            case 'Enter': if (!event.repeat) select(items[active]); break
        }
    }

    return (
        <div className="cp-v2-backdrop" onMouseDown={(event) => {
            if (event.target === event.currentTarget) onClose()
        }}>
            <div ref={dialogRef} className="cp-v2" role="dialog" aria-modal="true"
                aria-label={t('Command Palette')} onKeyDown={handleKeyDown}>
                <div className="cp-v2-search">
                    <input
                        role="combobox"
                        aria-label={t('Type a command or search...')}
                        placeholder={t('Type a command or search...')}
                        aria-autocomplete="list"
                        aria-expanded="true"
                        aria-controls={listId}
                        aria-describedby={`${listId}-hint`}
                        aria-activedescendant={active >= 0 ? optionId(active) : undefined}
                        autoComplete="off"
                        spellCheck={false}
                        value={query}
                        onChange={(event) => {
                            setQuery(event.target.value)
                            setActiveIndex(0)
                        }}
                    />
                    <button type="button" aria-label={t('Close')} onClick={onClose}>
                        <kbd dir="ltr">Esc</kbd>
                    </button>
                </div>
                <div className="cp-v2-list" role="listbox" id={listId} aria-label={t('Search results')}>
                    {sections.map(({ id, items: group }) => (
                        <div role="group" key={id} aria-labelledby={`${listId}-${id}`}>
                            <div className="cp-v2-heading" id={`${listId}-${id}`}>{labels[id]}</div>
                            {group.map((item) => {
                                const position = items.indexOf(item)
                                return (
                                    <div role="option" key={position} id={optionId(position)}
                                        aria-selected={active === position}
                                        onMouseMove={() => setActiveIndex(position)}
                                        onMouseDown={(event) => event.preventDefault()}
                                        onClick={() => select(item)}>
                                        <span className="cp-v2-copy">
                                            <bdi>{item.title}</bdi>
                                            {item.snippet && <bdi className="cp-v2-snippet">{item.snippet}</bdi>}
                                        </span>
                                        {item.source.shortcut && <kbd dir="ltr">{item.source.shortcut}</kbd>}
                                    </div>
                                )
                            })}
                        </div>
                    ))}
                </div>
                <div className="cp-v2-footer">
                    <div role="status">
                        {items.length ? t('Search results found', { count: items.length })
                            : commandsOnly ? t('No matching commands') : t('No results found.')}
                    </div>
                    <span id={`${listId}-hint`}>
                        {commandsOnly ? t('Remove > to search all modules.') : t('Type > to search commands only.')}
                    </span>
                </div>
            </div>
        </div>
    )
}
