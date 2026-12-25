import { useId, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import './TrackerShieldBadge.css'

export default function TrackerShieldBadge({ count, getDomains, buttonHost = null }) {
    const { t, i18n } = useTranslation()
    const [domains, setDomains] = useState(null)
    const detailsId = useId()
    if (!count) return null
    const expanded = domains !== null

    const label = t('Blocked {{count}} trackers', {
        count,
        defaultValue_one: 'Blocked {{count}} tracker',
        defaultValue_other: 'Blocked {{count}} trackers',
    })
    const button = (
        <button
            type="button"
            className="tracker-shield"
            aria-expanded={expanded}
            aria-controls={detailsId}
            aria-label={label}
            title={label}
            onClick={() => setDomains(expanded ? null : getDomains())}
        >
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" aria-hidden="true">
                <path d="M8 1.5 13.5 4v3.3c0 3.2-2.1 5.6-5.5 7.2-3.4-1.6-5.5-4-5.5-7.2V4L8 1.5Z" />
                <path d="m5.4 7.9 1.7 1.7 3.5-3.7" />
            </svg>
            <span className="tracker-shield__label">{label}</span>
            <span className="tracker-shield__count" aria-hidden="true">{count.toLocaleString(i18n.language)}</span>
            <svg className="tracker-shield__chevron" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.25" aria-hidden="true">
                <path d="m3 4.5 3 3 3-3" />
            </svg>
        </button>
    )

    return (
        <>
            {buttonHost ? createPortal(button, buttonHost) : button}
            <ul id={detailsId} className="tracker-shield__domains" hidden={!expanded} tabIndex={expanded ? 0 : undefined} aria-label={label}>
                {domains?.map((domain) => <li key={domain}><bdi>{domain}</bdi></li>)}
            </ul>
        </>
    )
}
