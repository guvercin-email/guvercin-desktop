import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useComposeEditorContext } from '../context/ComposeEditorContext.jsx'
import ComposeIcon from './ComposeIcon.jsx'
import './ComposeFormatTools.css'

const FONT_FAMILIES = [
    { value: 'sans-serif', label: 'Sans Serif' },
    { value: 'Arial, sans-serif', label: 'Arial' },
    { value: "'Aptos', sans-serif", label: 'Aptos' },
    { value: "'Georgia', serif", label: 'Georgia' },
    { value: "'Times New Roman', serif", label: 'Times New Roman' },
    { value: "'Courier New', monospace", label: 'Courier New' },
    { value: "'Verdana', sans-serif", label: 'Verdana' },
    { value: "'Trebuchet MS', sans-serif", label: 'Trebuchet MS' },
]

const FONT_SIZES = ['10px','11px','12px','13px','14px','16px','18px','20px','24px','28px','32px','36px']
const LINE_SPACINGS = ['1.0', '1.15', '1.4', '1.6', '2.0', '2.5', '3.0']

/**
 * The mail formatting toolbar, rendered outside the editor (in the app ribbon
 * or a detached compose window). All commands are proxied to the currently
 * mounted ComposeEditor via ComposeEditorContext.
 *
 * Like the ribbon's SubmenuBar, it lays the tools out in a single row and moves
 * whatever doesn't fit into a "⋯" overflow menu on the right — no wrapping.
 */
export default function ComposeFormatTools() {
    const { t } = useTranslation()
    const ctx = useComposeEditorContext()
    const controller = ctx?.controller || null
    const snapshot = ctx?.snapshot || null
    const disabled = !controller

    // Popups are position:fixed so they never get clipped by the ribbon row.
    const [linkPos, setLinkPos] = useState(null)
    const [spacingPos, setSpacingPos] = useState(null)
    const [linkUrl, setLinkUrl] = useState('')
    const [linkTitle, setLinkTitle] = useState('')
    const [moreOpen, setMoreOpen] = useState(false)

    const moreRef = useRef(null)

    useEffect(() => {
        const handleDown = (e) => {
            if (e.target.closest('.cf-popup') || e.target.closest('.cf-popup-trigger')) return
            setLinkPos(null)
            setSpacingPos(null)
            if (moreRef.current && !moreRef.current.contains(e.target)) setMoreOpen(false)
        }
        document.addEventListener('mousedown', handleDown)
        return () => document.removeEventListener('mousedown', handleDown)
    }, [])

    const active = snapshot?.active || {}
    const fontFamily = snapshot?.fontFamily || 'sans-serif'
    const fontSize = snapshot?.fontSize || '14px'
    const textColor = snapshot?.textColor || '#000000'
    const highlight = snapshot?.highlight || '#ffff00'
    const lineSpacing = snapshot?.lineSpacing || '1.6'

    const run = (fn) => {
        if (disabled) return
        fn()
    }

    const anchorFor = (e) => {
        // Read the rect now — e.currentTarget is nulled once the handler returns.
        const r = e.currentTarget.getBoundingClientRect()
        return { top: r.bottom + 4, left: r.left }
    }

    const openLink = (e) => {
        if (disabled) return
        if (controller.isLinkActive()) {
            controller.removeLink()
            return
        }
        const pos = anchorFor(e)
        setSpacingPos(null)
        setLinkPos((prev) => (prev ? null : pos))
    }

    const openSpacing = (e) => {
        if (disabled) return
        const pos = anchorFor(e)
        setLinkPos(null)
        setSpacingPos((prev) => (prev ? null : pos))
    }

    const handleInsertLink = () => {
        if (!controller || !linkUrl.trim()) return
        controller.insertLink(linkUrl, linkTitle)
        setLinkPos(null)
        setLinkUrl('')
        setLinkTitle('')
    }

    // ── Tool groups (each stays intact; overflow moves whole groups) ──
    const groups = [
        <div className="ce-toolbar-group" key="history">
            <button type="button" disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={() => run(() => controller.undo())} title={t('Undo')} aria-label={t('Undo')}><ComposeIcon name="undo" /></button>
            <button type="button" disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={() => run(() => controller.redo())} title={t('Redo')} aria-label={t('Redo')}><ComposeIcon name="redo" /></button>
        </div>,
        <div className="ce-toolbar-group" key="font">
            <select value={fontFamily} disabled={disabled} onChange={(e) => run(() => controller.setFontFamily(e.target.value))} title={t('Font Family')} aria-label={t('Font Family')}>
                {FONT_FAMILIES.map((f) => <option key={f.value} value={f.value}>{f.label}</option>)}
            </select>
        </div>,
        <div className="ce-toolbar-group" key="size">
            <select value={fontSize} disabled={disabled} onChange={(e) => run(() => controller.setFontSize(e.target.value))} title={t('Font Size')} aria-label={t('Font Size')}>
                {FONT_SIZES.map((s) => <option key={s} value={s}>{parseInt(s, 10)}</option>)}
            </select>
        </div>,
        <div className="ce-toolbar-group" key="marks">
            <button type="button" disabled={disabled} className={active.strong ? 'active' : ''} onMouseDown={(e) => e.preventDefault()} onClick={() => run(() => controller.toggleBold())} title={t('Bold')} aria-label={t('Bold')}><ComposeIcon name="bold" /></button>
            <button type="button" disabled={disabled} className={active.em ? 'active' : ''} onMouseDown={(e) => e.preventDefault()} onClick={() => run(() => controller.toggleItalic())} title={t('Italic')} aria-label={t('Italic')}><ComposeIcon name="italic" /></button>
            <button type="button" disabled={disabled} className={active.underline ? 'active' : ''} onMouseDown={(e) => e.preventDefault()} onClick={() => run(() => controller.toggleUnderline())} title={t('Underline')} aria-label={t('Underline')}><ComposeIcon name="underline" /></button>
            <button type="button" disabled={disabled} className={active.strikethrough ? 'active' : ''} onMouseDown={(e) => e.preventDefault()} onClick={() => run(() => controller.toggleStrike())} title={t('Strikethrough')} aria-label={t('Strikethrough')}><ComposeIcon name="strike" /></button>
        </div>,
        <div className="ce-toolbar-group" key="color">
            <label className="ce-color-wrap" title={t('Text Color')} aria-label={t('Text Color')}>
                <ComposeIcon name="textColor" swatch={textColor} />
                <input type="color" value={textColor} disabled={disabled} onChange={(e) => run(() => controller.setTextColor(e.target.value))} aria-label={t('Text Color')} />
            </label>
            <label className="ce-color-wrap" title={t('Highlight Color')} aria-label={t('Highlight Color')}>
                <ComposeIcon name="highlight" swatch={highlight} />
                <input type="color" value={highlight} disabled={disabled} onChange={(e) => run(() => controller.setHighlight(e.target.value))} aria-label={t('Highlight Color')} />
            </label>
        </div>,
        <div className="ce-toolbar-group" key="align">
            <button type="button" disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={() => run(() => controller.align('left'))} title={t('Align Left')} aria-label={t('Align Left')}><ComposeIcon name="alignLeft" /></button>
            <button type="button" disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={() => run(() => controller.align('center'))} title={t('Center')} aria-label={t('Center')}><ComposeIcon name="alignCenter" /></button>
            <button type="button" disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={() => run(() => controller.align('right'))} title={t('Align Right')} aria-label={t('Align Right')}><ComposeIcon name="alignRight" /></button>
        </div>,
        <div className="ce-toolbar-group" key="lists">
            <button type="button" disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={() => run(() => controller.orderedList())} title={t('Numbered List')} aria-label={t('Numbered List')}><ComposeIcon name="numberedList" /></button>
            <button type="button" disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={() => run(() => controller.bulletList())} title={t('Bullet List')} aria-label={t('Bullet List')}><ComposeIcon name="bulletList" /></button>
        </div>,
        <div className="ce-toolbar-group" key="indent">
            <button type="button" disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={() => run(() => controller.outdent())} title={t('Decrease Indent')} aria-label={t('Decrease Indent')}><ComposeIcon name="outdent" /></button>
            <button type="button" disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={() => run(() => controller.indent())} title={t('Increase Indent')} aria-label={t('Increase Indent')}><ComposeIcon name="indent" /></button>
        </div>,
        <div className="ce-toolbar-group" key="quote">
            <button type="button" disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={() => run(() => controller.blockquote())} title={t('Quote')} aria-label={t('Quote')}><ComposeIcon name="quote" /></button>
        </div>,
        <div className="ce-toolbar-group" key="link">
            <button type="button" disabled={disabled} className={`cf-popup-trigger ${active.link ? 'active' : ''}`} onMouseDown={(e) => e.preventDefault()} onClick={openLink} title={t('Insert Link')} aria-label={t('Insert Link')}><ComposeIcon name="link" /></button>
        </div>,
        <div className="ce-toolbar-group" key="clear">
            <button type="button" disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={() => run(() => controller.clearFormatting())} title={t('Clear Formatting')} aria-label={t('Clear Formatting')}><ComposeIcon name="clear" /></button>
        </div>,
        <div className="ce-toolbar-group" key="case">
            <button type="button" disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={() => run(() => controller.changeCase())} title={t('Change Case')} aria-label={t('Change Case')}><ComposeIcon name="changeCase" /></button>
        </div>,
        <div className="ce-toolbar-group" key="spacing">
            <button type="button" disabled={disabled} className="cf-popup-trigger" onMouseDown={(e) => e.preventDefault()} onClick={openSpacing} title={t('Line Spacing')} aria-label={t('Line Spacing')}><ComposeIcon name="lineSpacing" /></button>
        </div>,
        <div className="ce-toolbar-group" key="script">
            <button type="button" disabled={disabled} className={active.subscript ? 'active' : ''} onMouseDown={(e) => e.preventDefault()} onClick={() => run(() => controller.toggleSubscript())} title={t('Subscript')} aria-label={t('Subscript')}><ComposeIcon name="subscript" /></button>
            <button type="button" disabled={disabled} className={active.superscript ? 'active' : ''} onMouseDown={(e) => e.preventDefault()} onClick={() => run(() => controller.toggleSuperscript())} title={t('Superscript')} aria-label={t('Superscript')}><ComposeIcon name="superscript" /></button>
        </div>,
        <div className="ce-toolbar-group" key="image">
            <button type="button" disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={() => run(() => controller.insertImage())} title={t('Insert Image')} aria-label={t('Insert Image')}><ComposeIcon name="image" /></button>
        </div>,
    ]

    // ── Overflow measurement: keep one row, push extras into a ⋯ menu ──
    const containerRef = useRef(null)
    const measureRef = useRef(null)
    const [visibleCount, setVisibleCount] = useState(groups.length)

    useLayoutEffect(() => {
        const recompute = () => {
            const container = containerRef.current
            const measure = measureRef.current
            if (!container || !measure) return
            const items = Array.from(measure.querySelectorAll('.ce-toolbar-group'))
            const containerWidth = container.clientWidth
            const widths = items.map((el) => el.getBoundingClientRect().width + 8)
            const total = widths.reduce((a, b) => a + b, 0)
            if (total <= containerWidth) {
                setVisibleCount((prev) => (prev === items.length ? prev : items.length))
                return
            }
            const moreBtnWidth = 44
            let used = moreBtnWidth
            let count = 0
            for (const w of widths) {
                if (used + w <= containerWidth) { used += w; count += 1 } else break
            }
            setVisibleCount((prev) => (prev === count ? prev : count))
        }
        recompute()
        const ro = new ResizeObserver(recompute)
        if (containerRef.current) ro.observe(containerRef.current)
        return () => ro.disconnect()
        // groups is rebuilt each render but its length/structure is stable, so
        // the observer only needs to be wired up once.
    }, [])

    const visible = groups.slice(0, visibleCount)
    const overflow = groups.slice(visibleCount)

    return (
        <div className={`cf-tools-bar ${disabled ? 'cf-tools--disabled' : ''}`} ref={containerRef}>
            {/* Hidden measurer: full set, used only to compute widths */}
            <div className="cf-measure" aria-hidden="true" ref={measureRef}>
                <div className="ce-toolbar cf-tools">{groups.map((g, i) => <Fragment key={i}>{g}</Fragment>)}</div>
            </div>

            {/* Visible single row */}
            <div className="ce-toolbar cf-tools cf-tools--visible">{visible}</div>

            {/* Overflow ⋯ menu */}
            {overflow.length > 0 && (
                <div className="cf-more" ref={moreRef}>
                    <button
                        type="button"
                        className="db-submenu-more-btn cf-popup-trigger"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => setMoreOpen((v) => !v)}
                        title={t('More')} aria-label={t('More')}
                        aria-expanded={moreOpen}
                    >
                        <ComposeIcon name="more" />
                    </button>
                    {moreOpen && (
                        <div className="db-overflow-menu cf-overflow-menu">
                            {overflow.map((g, i) => <div key={i} className="cf-overflow-row">{g}</div>)}
                        </div>
                    )}
                </div>
            )}

            {/* Link dialog (fixed, anchored to trigger) */}
            {linkPos && (
                <div className="ce-link-dialog cf-popup" style={{ top: linkPos.top, left: linkPos.left }}>
                    <input type="url" placeholder={t('https://example.com')} value={linkUrl} autoFocus
                        onChange={(e) => setLinkUrl(e.target.value)}
                        onKeyDown={(e) => e.key === 'Enter' && handleInsertLink()} />
                    <input type="text" placeholder={t('Link title (optional)')} value={linkTitle}
                        onChange={(e) => setLinkTitle(e.target.value)}
                        onKeyDown={(e) => e.key === 'Enter' && handleInsertLink()} />
                    <div className="ce-link-dialog-actions">
                        <button type="button" onClick={() => setLinkPos(null)}>{t('Cancel')}</button>
                        <button type="button" className="primary" onClick={handleInsertLink}>{t('Add')}</button>
                    </div>
                </div>
            )}

            {/* Line-spacing popup (fixed, anchored to trigger) */}
            {spacingPos && (
                <div className="ce-linespacing-popup cf-popup" style={{ top: spacingPos.top, left: spacingPos.left }}>
                    {LINE_SPACINGS.map((s) => (
                        <button key={s} type="button" className={lineSpacing === s ? 'active' : ''}
                            onClick={() => { controller.setLineSpacing(s); setSpacingPos(null) }}>{s}</button>
                    ))}
                </div>
            )}
        </div>
    )
}
