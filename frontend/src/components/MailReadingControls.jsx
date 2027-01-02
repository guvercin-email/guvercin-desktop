import { useMemo, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { DEFAULT_READER_TYPOGRAPHY, readerTypographyStyle } from './ReaderTypographyPopover.jsx'

const ZOOM_LEVELS = [75, 90, 100, 110, 125, 150, 175, 200]
const FONT_SIZES = [12, 14, 15, 16, 18, 20, 24]
const ZOOM_KEY = 'mail_reading_zoom'
const FONT_SIZE_KEY = 'mail_reading_font_size'
const TYPOGRAPHY_KEY = 'mail_reading_typography'
// The reading options name four of the sizes above. Both controls share one
// stored size, so they can never disagree.
const FONT_PRESETS = { small: 14, default: 15, large: 18, xl: 20 }
// HTML mail is laid out in pixels; "standard" keeps the reader's usual width.
const HTML_WIDTHS = { narrow: '600px', standard: '820px', wide: '1040px' }
const TYPOGRAPHY_CHOICES = {
    lineSpacing: ['compact', 'comfortable', 'relaxed'],
    readingWidth: ['narrow', 'standard', 'wide'],
    darkModeRescue: [true, false],
}
const CHANGE_EVENT = 'guvercin-mail-reading-change'

function subscribe(onChange) {
    window.addEventListener(CHANGE_EVENT, onChange)
    window.addEventListener('storage', onChange)
    return () => {
        window.removeEventListener(CHANGE_EVENT, onChange)
        window.removeEventListener('storage', onChange)
    }
}

function readValue(key, allowed, fallback) {
    const value = Number(localStorage.getItem(key))
    return allowed.includes(value) ? value : fallback
}

const readZoom = () => readValue(ZOOM_KEY, ZOOM_LEVELS, 100)
const readFontSize = () => readValue(FONT_SIZE_KEY, FONT_SIZES, 15)

const readTypography = () => localStorage.getItem(TYPOGRAPHY_KEY) || ''

function parseTypography(raw) {
    let saved = null
    try { saved = JSON.parse(raw) } catch { /* Fall back to the defaults. */ }
    return Object.fromEntries(Object.entries(TYPOGRAPHY_CHOICES).map(([key, allowed]) => (
        [key, allowed.includes(saved?.[key]) ? saved[key] : DEFAULT_READER_TYPOGRAPHY[key]]
    )))
}

function saveValue(key, value) {
    localStorage.setItem(key, String(value))
    window.dispatchEvent(new Event(CHANGE_EVENT))
}

export function useMailReadingSettings() {
    const zoom = useSyncExternalStore(subscribe, readZoom)
    const fontSize = useSyncExternalStore(subscribe, readFontSize)
    const rawTypography = useSyncExternalStore(subscribe, readTypography)
    const typography = useMemo(() => ({
        ...parseTypography(rawTypography),
        // A size without a preset leaves every size choice unselected.
        fontSize: Object.keys(FONT_PRESETS).find((key) => FONT_PRESETS[key] === fontSize) ?? 'custom',
    }), [fontSize, rawTypography])
    const { lineHeight, maxInlineSize } = readerTypographyStyle(typography)
    return {
        zoom,
        fontSize,
        typography,
        style: {
            '--mail-reading-zoom': zoom / 100,
            '--mail-reading-font-size': `${fontSize}px`,
            '--mail-reading-line-height': lineHeight,
            '--mail-reading-width': maxInlineSize,
            '--mail-reading-html-width': HTML_WIDTHS[typography.readingWidth],
        },
        changeTypography({ fontSize: preset, ...rest }) {
            if (preset !== typography.fontSize && FONT_PRESETS[preset]) saveValue(FONT_SIZE_KEY, FONT_PRESETS[preset])
            saveValue(TYPOGRAPHY_KEY, JSON.stringify(rest))
        },
        changeZoom(value) {
            saveValue(ZOOM_KEY, value)
        },
        changeFontSize(value) {
            saveValue(FONT_SIZE_KEY, value)
        },
    }
}

export default function MailReadingControls({ settings }) {
    const { t } = useTranslation()
    return (
        <div className="db-mail-reading-controls">
            <label>
                {t('Message zoom')}
                <select value={settings.zoom} onChange={(event) => settings.changeZoom(Number(event.target.value))}>
                    {ZOOM_LEVELS.map((value) => <option key={value} value={value}>{value}%</option>)}
                </select>
            </label>
            <label>
                {t('Plain-text size')}
                <select value={settings.fontSize} onChange={(event) => settings.changeFontSize(Number(event.target.value))}>
                    {FONT_SIZES.map((value) => <option key={value} value={value}>{value} {t('px')}</option>)}
                </select>
            </label>
        </div>
    )
}
