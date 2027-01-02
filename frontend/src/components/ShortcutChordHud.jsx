import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
    DEFAULT_CHORDS,
    DEFAULT_CHORD_TIMEOUT_MS,
    createChordEngine,
    normalizeChordKey,
    parseChord,
} from '../utils/chordShortcuts.js'
import './ShortcutChordHud.css'

/** Keycap text for a chord token: letters upper-cased, symbols as typed. */
export function chordKeyLabel(token) {
    return typeof token === 'string' && /^\p{Ll}$/u.test(token) ? token.toUpperCase() : String(token ?? '')
}

function availableFor(chords, prefix) {
    if (!prefix) return []
    const token = normalizeChordKey(String(prefix))
    const out = []
    for (const chord of chords ?? []) {
        const tokens = parseChord(chord?.keys)
        if (tokens && tokens[0] === token) out.push({ key: tokens[1], action: chord.action, label: chord.label ?? chord.action })
    }
    return out
}

/**
 * Floating "which key next?" pill for two-key navigation chords.
 *
 * Uncontrolled (default): listens for keydown on `target` (the window), runs
 * the chord engine itself and calls `onChord({ action, keys, label })` when a
 * chord completes. Controlled: pass `prefix` (a string or null) to only render
 * the HUD for a prefix tracked elsewhere; no listener is attached then.
 *
 * The live region is always mounted so screen readers announce the pill the
 * moment a prefix is armed, and announce nothing while it is idle.
 */
export default function ShortcutChordHud({
    onChord,
    enabled = true,
    timeoutMs = DEFAULT_CHORD_TIMEOUT_MS,
    chords = DEFAULT_CHORDS,
    prefix: controlledPrefix,
    target,
}) {
    const { t } = useTranslation()
    const controlled = controlledPrefix !== undefined
    const [ownPrefix, setOwnPrefix] = useState(null)
    const onChordRef = useRef(onChord)
    onChordRef.current = onChord

    useEffect(() => {
        if (controlled || !enabled) {
            setOwnPrefix(null)
            return undefined
        }
        const node = target ?? globalThis.window
        if (!node?.addEventListener) return undefined
        const engine = createChordEngine({
            timeoutMs,
            chords,
            onPrefixChange: setOwnPrefix,
            onMatch: (match) => onChordRef.current?.(match),
        })
        const listener = (event) => engine.handleKeyDown(event)
        node.addEventListener('keydown', listener)
        return () => {
            node.removeEventListener('keydown', listener)
            engine.destroy()
            setOwnPrefix(null)
        }
    }, [controlled, enabled, target, timeoutMs, chords])

    const prefix = controlled ? controlledPrefix : ownPrefix
    const items = useMemo(() => availableFor(chords, prefix), [chords, prefix])
    const active = Boolean(prefix) && items.length > 0

    return (
        <div
            className={`chord-hud${active ? ' is-active' : ''}`}
            role="status"
            aria-live="polite"
            aria-atomic="true"
            data-testid="shortcut-chord-hud"
        >
            {active && (
                <div className="chord-hud__pill">
                    <span className="chord-hud__title">
                        <kbd className="chord-hud__kbd chord-hud__kbd--prefix">{chordKeyLabel(normalizeChordKey(String(prefix)))}</kbd>
                        <span>{t('Navigation')}</span>
                    </span>
                    <ul className="chord-hud__list">
                        {items.map((item) => (
                            <li key={item.key} className="chord-hud__item" data-action={item.action}>
                                <kbd className="chord-hud__kbd">{chordKeyLabel(item.key)}</kbd>
                                <span className="chord-hud__label">{t(item.label)}</span>
                            </li>
                        ))}
                    </ul>
                    <span className="chord-hud__hint">
                        <kbd className="chord-hud__kbd">Esc</kbd>
                        <span>{t('Cancel')}</span>
                    </span>
                </div>
            )}
        </div>
    )
}
