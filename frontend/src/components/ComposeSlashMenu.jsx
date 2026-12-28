import { useId, useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import './ComposeSlashMenu.css'

export default function ComposeSlashMenu({ view, active, items, onChoose }) {
    const { t } = useTranslation()
    const id = useId()
    const menuRef = useRef(null)
    const index = items.length ? active.index % items.length : -1
    const labels = { snippet: t('Insert snippet'), template: t('Template'), signature: t('Signature') }
    const message = active.pending ? t('Loading…') : active.error || (!items.length && t('No results found.'))

    useLayoutEffect(() => {
        const menu = menuRef.current
        const editor = view.dom
        const position = () => {
            if (view.isDestroyed || !menu.isConnected) return
            const caret = view.coordsAtPos(active.to)
            const below = window.innerHeight - caret.bottom - 12
            const above = caret.top - 12
            const flip = below < 288 && above > below
            const left = getComputedStyle(editor).direction === 'rtl' ? caret.right - menu.offsetWidth : caret.left
            menu.style.left = `${Math.max(8, Math.min(left, window.innerWidth - menu.offsetWidth - 8))}px`
            menu.style.maxHeight = `${Math.min(288, Math.max(0, flip ? above : below))}px`
            menu.style.top = `${flip ? caret.top - menu.offsetHeight - 4 : caret.bottom + 4}px`
        }
        position()
        window.addEventListener('resize', position)
        document.addEventListener('scroll', position, true)
        editor.setAttribute('aria-controls', id)
        const option = menu.querySelector('[aria-selected="true"]')
        if (option) {
            editor.setAttribute('aria-activedescendant', option.id)
            option.scrollIntoView?.({ block: 'nearest' })
        }
        return () => {
            window.removeEventListener('resize', position)
            document.removeEventListener('scroll', position, true)
            editor.removeAttribute('aria-controls')
            editor.removeAttribute('aria-activedescendant')
        }
    }, [view, active, id, index, items.length])

    return createPortal(
        <div className="ce-slash" ref={menuRef} onMouseDown={(event) => event.preventDefault()}>
            <div role="status" className="ce-slash__status">
                {message || t('Commands available: {{number}}', { number: items.length })}
            </div>
            <div role="listbox" id={id} aria-label={t('Compose commands')} aria-busy={!!active.pending}>
                {items.map((item, i) => (
                    <div role="option" id={`${id}-${i}`} key={`${item.source}-${item.kind}-${item.id}`}
                        aria-selected={index === i} aria-disabled={!!active.pending}
                        onClick={() => { if (!active.pending) onChoose(view, item) }}>
                        <span aria-hidden="true">{index === i && '✓'}</span>
                        <div>
                            <bdi>{item.label}</bdi>
                            {item.description && <small>{labels[item.kind]} · {item.description} {item.shortcut}</small>}
                        </div>
                    </div>
                ))}
            </div>
        </div>, document.body,
    )
}
