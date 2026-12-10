import { useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

const ZOOM_LEVELS = [75, 90, 100, 110, 125, 150, 175, 200]
const FONT_SIZES = [12, 14, 15, 16, 18, 20, 24]
const ZOOM_KEY = 'mail_reading_zoom'
const FONT_SIZE_KEY = 'mail_reading_font_size'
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

function saveValue(key, value) {
    localStorage.setItem(key, String(value))
    window.dispatchEvent(new Event(CHANGE_EVENT))
}

export function useMailReadingSettings() {
    const zoom = useSyncExternalStore(subscribe, readZoom)
    const fontSize = useSyncExternalStore(subscribe, readFontSize)
    return {
        zoom,
        fontSize,
        style: {
            '--mail-reading-zoom': zoom / 100,
            '--mail-reading-font-size': `${fontSize}px`,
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
