import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

const ICONS = '/img/icons'

// The icon set has no reply-all artwork, so it is drawn here.
export const Icon = ({ name }) => name === 'reply-all' ? (
    <svg viewBox="0 0 16 16" className="svg-icon-inline" aria-hidden="true">
        <path d="M5 4 1.5 7.5 5 11M8.5 4 5 7.5 8.5 11M5.5 7.5H11a3.5 3.5 0 0 1 3.5 3.5v1"
            fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
) : <img alt="" src={`${ICONS}/${name}.svg`} className="svg-icon-inline" />

/**
 * A button that opens a grouped list of actions. `groups` is an array of
 * arrays; falsy groups and items are dropped, and a separator is drawn between
 * the groups that remain. Items: { key, label, icon, onSelect, disabled,
 * checked, title } or { key, node } for a custom row.
 */
export function ActionMenu({ groups, label, className = '', buttonClassName = '', align = 'end' }) {
    const [open, setOpen] = useState(false)
    const ownRef = useRef(null)
    const buttonRef = useRef(null)
    const panelRef = useRef(null)
    const panelId = useId()

    useEffect(() => {
        if (!open) return undefined
        const onPointerDown = (event) => {
            if (!ownRef.current?.contains(event.target)) setOpen(false)
        }
        const onKeyDown = (event) => {
            if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                setOpen(false)
                buttonRef.current?.focus()
                return
            }
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
            if (event.target?.tagName === 'SELECT') return
            const items = Array.from(panelRef.current?.querySelectorAll('button:not(:disabled)') || [])
            if (!items.length) return
            event.preventDefault()
            event.stopPropagation()
            const step = event.key === 'ArrowDown' ? 1 : -1
            const index = items.indexOf(document.activeElement)
            const next = index < 0 ? (step > 0 ? 0 : items.length - 1) : (index + step + items.length) % items.length
            items[next].focus()
        }
        // The mail iframe swallows pointer events, but it takes focus.
        const onBlur = () => setOpen(false)
        document.addEventListener('mousedown', onPointerDown)
        window.addEventListener('keydown', onKeyDown, true)
        window.addEventListener('blur', onBlur)
        return () => {
            document.removeEventListener('mousedown', onPointerDown)
            window.removeEventListener('keydown', onKeyDown, true)
            window.removeEventListener('blur', onBlur)
        }
    }, [open])

    const visibleGroups = groups
        .map((group) => (group || []).filter(Boolean))
        .filter((group) => group.length > 0)

    return (
        <div className={`db-action-menu ${className}`.trim()} ref={ownRef}>
            <button
                ref={buttonRef}
                type="button"
                className={`${buttonClassName}${open ? ' submenu-open' : ''}`.trim()}
                aria-label={label}
                title={label}
                aria-expanded={open}
                aria-controls={open ? panelId : undefined}
                onClick={() => setOpen((value) => !value)}
            >
                <Icon name="three-point" />
            </button>
            {open && (
                <div id={panelId} ref={panelRef} className={`db-action-menu__panel db-action-menu__panel--${align}`}
                    onWheel={(event) => event.stopPropagation()}>
                    {visibleGroups.map((group, index) => (
                        <div key={group[0].key} className="db-action-menu__group">
                            {index > 0 && <hr className="db-submenu-popover__divider" />}
                            {group.map((item) => item.node ? (
                                <React.Fragment key={item.key}>{item.node}</React.Fragment>
                            ) : (
                                <button
                                    key={item.key}
                                    type="button"
                                    className="db-submenu-popover__item"
                                    disabled={item.disabled}
                                    title={item.title}
                                    aria-pressed={item.checked}
                                    onClick={() => {
                                        setOpen(false)
                                        item.onSelect?.()
                                    }}
                                >
                                    {item.checked === undefined
                                        ? (item.icon ? <Icon name={item.icon} /> : <span className="db-action-menu__icon-gap" />)
                                        : <span className="db-action-menu__check" aria-hidden="true">{item.checked ? '✓' : ''}</span>}
                                    <span>{item.label}</span>
                                </button>
                            ))}
                        </div>
                    ))}
                </div>
            )}
        </div>
    )
}

/**
 * The single mail toolbar: New Mail, the message actions, and everything else
 * behind one overflow menu. `actions` are { key, label, icon, onClick,
 * disabled, title, groupStart, wrapRef, open, popover }. The message actions
 * only show while there is a message to act on. `inNavbar` is the version that
 * shares the navbar's row, where the actions are icons with tooltips.
 */
export default function MailToolbar({ toolbarStyle, onNewMail, actions, menuGroups, menuRef, inNavbar = false, children = null }) {
    const { t } = useTranslation()
    const showIcon = toolbarStyle !== 'text_small'
    const showLabel = !inNavbar && toolbarStyle !== 'icon_small' && toolbarStyle !== 'icon_large'
    const hasActions = actions.some((action) => !action.disabled)

    // Acting on a message can leave nothing selected, which removes the button
    // that was just pressed. Keyboard focus then moves on to New Mail.
    const newMailRef = useRef(null)
    const keyboardInActions = useRef(false)
    useLayoutEffect(() => {
        if (hasActions || !keyboardInActions.current) return
        keyboardInActions.current = false
        newMailRef.current?.focus()
    }, [hasActions])

    return (
        <div className={`db-tools-bar${inNavbar ? ' db-tools-bar--navbar' : ''}`}>
            <div className={`db-submenu db-mail-actionbar db-submenu--${toolbarStyle}`} role="group" aria-label={t('Toolbar')}>
                <button ref={newMailRef} type="button" className="db-submenu-main-btn db-new-mail-btn" onClick={onNewMail}>
                    {showIcon && <span className="db-submenu-main-btn__icon"><Icon name="new-mail" /></span>}
                    <span className="db-submenu-main-btn__text">{t('New Mail')}</span>
                </button>
                {hasActions && (
                    <ul
                        className="db-mail-actionbar__actions"
                        onFocus={(event) => { keyboardInActions.current = event.target.matches(':focus-visible') }}
                        onBlur={() => { keyboardInActions.current = false }}
                    >
                        {actions.map((action) => (
                            <li
                                key={action.key}
                                ref={action.wrapRef}
                                className={`db-submenu-menu-wrap${action.groupStart ? ' db-mail-actionbar__group-start' : ''}`}
                            >
                                <button
                                    type="button"
                                    className={`db-submenu-main-btn${action.open ? ' submenu-open' : ''}`}
                                    disabled={action.disabled}
                                    title={action.title || action.label}
                                    aria-label={action.label}
                                    aria-expanded={action.popover === undefined ? undefined : Boolean(action.open)}
                                    onClick={action.onClick}
                                >
                                    {showIcon && <span className="db-submenu-main-btn__icon"><Icon name={action.icon} /></span>}
                                    {showLabel && <span className="db-submenu-main-btn__text">{action.label}</span>}
                                </button>
                                {action.open && action.popover}
                            </li>
                        ))}
                    </ul>
                )}
                <div ref={menuRef}>
                    <ActionMenu groups={menuGroups} label={t('More actions')} buttonClassName="db-submenu-more-btn" align="start" />
                </div>
                {children}
            </div>
        </div>
    )
}
