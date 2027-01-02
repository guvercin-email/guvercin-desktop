import { useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import './ReaderTypographyPopover.css'

export const DEFAULT_READER_TYPOGRAPHY = Object.freeze({
    fontSize: 'default',
    lineSpacing: 'comfortable',
    readingWidth: 'standard',
    darkModeRescue: false,
})

// Apply to the reading column. The host decides when to rescue or restore its mail frame.
export function readerTypographyStyle(settings) {
    const { fontSize, lineSpacing, readingWidth } = { ...DEFAULT_READER_TYPOGRAPHY, ...settings }
    const size = { small: '14px', default: '15px', large: '18px', xl: '20px' }[fontSize]
    return {
        '--mail-reading-font-size': size,
        fontSize: size,
        lineHeight: { compact: 1.35, comfortable: 1.65, relaxed: 1.85 }[lineSpacing],
        maxInlineSize: { narrow: '52ch', standard: '68ch', wide: '80ch' }[readingWidth],
    }
}

function Choices({ legend, name, choices, value, onChange }) {
    return (
        <fieldset>
            <legend>{legend}</legend>
            <div className="reader-type__choices">
                {Object.entries(choices).map(([key, label]) => (
                    <label key={key}>
                        <input type="radio" name={name} value={key}
                            checked={value === key} onChange={() => onChange(key)} />
                        <span>{label}</span>
                    </label>
                ))}
            </div>
        </fieldset>
    )
}

/** Supply value/onChange to control settings, or omit value for local state. */
export default function ReaderTypographyPopover({ value, onChange }) {
    const { t } = useTranslation()
    const id = useId()
    const trigger = useRef(null)
    const panel = useRef(null)
    const [open, setOpen] = useState(false)
    const [local, setLocal] = useState(DEFAULT_READER_TYPOGRAPHY)
    const settings = value === undefined ? local : { ...DEFAULT_READER_TYPOGRAPHY, ...value }
    const isDefault = Object.entries(DEFAULT_READER_TYPOGRAPHY).every(([key, initial]) => settings[key] === initial)
    const title = t('Reading options')

    function update(patch) {
        const next = { ...settings, ...patch }
        if (value === undefined) setLocal(next)
        onChange?.(next)
    }

    function close() {
        setOpen(false)
        trigger.current.focus()
    }

    useLayoutEffect(() => {
        if (!open) return
        const button = trigger.current
        const dialog = panel.current
        const doc = button.ownerDocument
        const view = doc.defaultView

        function position() {
            const rect = button.getBoundingClientRect()
            const rtl = view.getComputedStyle(button).direction === 'rtl'
            const start = rtl ? view.innerWidth - rect.right : rect.left
            const below = view.innerHeight - rect.bottom - 12
            const above = rect.top - 12
            const flip = below < dialog.scrollHeight && above > below
            dialog.style.insetInlineStart = `${Math.max(8, Math.min(start, view.innerWidth - dialog.offsetWidth - 8))}px`
            dialog.style.maxBlockSize = `${Math.max(0, flip ? above : below)}px`
            dialog.style.insetBlockStart = `${flip ? rect.top - dialog.offsetHeight - 4 : rect.bottom + 4}px`
        }
        function dismissOutside(event) {
            if (!dialog.contains(event.target) && !button.contains(event.target)) setOpen(false)
        }

        // A click inside the mail frame reaches this document only as a blur.
        const dismiss = () => setOpen(false)

        position()
        const firstChoice = dialog.querySelector('input:checked') ?? dialog.querySelector('input')
        firstChoice.focus()
        doc.addEventListener('pointerdown', dismissOutside, true)
        doc.addEventListener('focusin', dismissOutside)
        doc.addEventListener('scroll', position, true)
        view.addEventListener('resize', position)
        view.addEventListener('blur', dismiss)
        return () => {
            doc.removeEventListener('pointerdown', dismissOutside, true)
            doc.removeEventListener('focusin', dismissOutside)
            doc.removeEventListener('scroll', position, true)
            view.removeEventListener('resize', position)
            view.removeEventListener('blur', dismiss)
        }
    }, [open])

    return (
        <div className="reader-type" onKeyDown={(event) => {
            if (open && event.key === 'Escape' && !event.nativeEvent.isComposing) {
                event.preventDefault()
                event.stopPropagation()
                close()
            }
        }}>
            <button type="button" ref={trigger} className="reader-type__trigger"
                aria-label={title} title={title} aria-haspopup="dialog"
                aria-expanded={open} aria-controls={open ? id : undefined}
                onClick={open ? close : () => setOpen(true)}>
                <span aria-hidden="true">Aa</span>
            </button>
            {open && (
                <section role="dialog" id={id} ref={panel} className="reader-type__panel" aria-labelledby={`${id}-title`}>
                    <div className="reader-type__row">
                        <strong id={`${id}-title`}>{title}</strong>
                        <button type="button" aria-label={t('Close')} onClick={close}>×</button>
                    </div>
                    <Choices legend={t('Font size')} name={`${id}-size`} value={settings.fontSize}
                        choices={{ small: t('Small'), default: t('Default'), large: t('Large'), xl: t('XL') }}
                        onChange={(fontSize) => update({ fontSize })} />
                    <Choices legend={t('Line Spacing')} name={`${id}-spacing`} value={settings.lineSpacing}
                        choices={{ compact: t('Compact'), comfortable: t('Comfortable'), relaxed: t('Relaxed') }}
                        onChange={(lineSpacing) => update({ lineSpacing })} />
                    <Choices legend={t('Reading width')} name={`${id}-width`} value={settings.readingWidth}
                        choices={{ narrow: t('Narrow'), standard: t('Standard'), wide: t('Wide') }}
                        onChange={(readingWidth) => update({ readingWidth })} />
                    <div className="reader-type__row">
                        <label>
                            <input type="checkbox" checked={settings.darkModeRescue}
                                onChange={(event) => update({ darkModeRescue: event.target.checked })} />
                            {t('Dark-mode contrast rescue')}
                        </label>
                        <button type="button" aria-disabled={isDefault}
                            onClick={() => { if (!isDefault) update(DEFAULT_READER_TYPOGRAPHY) }}>
                            {t('Reset')}
                        </button>
                    </div>
                </section>
            )}
        </div>
    )
}
