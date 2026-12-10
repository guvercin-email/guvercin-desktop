import { useTranslation } from 'react-i18next'
import { version } from '../../package.json'
import './DemoBadge.css'

export default function DemoBadge() {
  const { t } = useTranslation()
  const description = t('Demo data stays in this tab. No email is sent.')
  return (
    <div className="demo-badge" title={description}>
      <span className="demo-badge__pill">Demo · {version}</span>
      <span className="demo-badge__text">{description}</span>
    </div>
  )
}
