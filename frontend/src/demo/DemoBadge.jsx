import { useTranslation } from 'react-i18next'
import { version } from '../../package.json'
import './DemoBadge.css'

export default function DemoBadge() {
  const { t, i18n } = useTranslation()
  const description = t('Demo data stays in this tab. No email is sent.')
  // guvercin.email serves Turkish under /tr/; every other language reads the English page.
  // `language`, not `resolvedLanguage`: i18n.js starts with only the English bundle and
  // adds the user's later, which leaves `resolvedLanguage` stuck at 'en'.
  const tr = String(i18n.language || '').toLowerCase().startsWith('tr')
  const downloadHref = `https://guvercin.email/${tr ? 'tr/' : ''}download.html`
  return (
    <div className="demo-badge" title={description}>
      <span className="demo-badge__pill">Demo · {version}</span>
      <span className="demo-badge__text">{description}</span>
      <a className="demo-badge__download" href={downloadHref}>{t('Download desktop')}</a>
    </div>
  )
}
