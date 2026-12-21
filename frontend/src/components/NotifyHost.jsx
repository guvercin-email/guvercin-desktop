import { useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import './NotifyHost.css'
import {
  dismissNotification,
  getNotifications,
  subscribeNotifications,
} from '../utils/notify.js'

const LEVEL_ACCENTS = {
  info: 'var(--c-primary, #3b82f6)',
  success: 'var(--c-success, #22c55e)',
  warning: 'var(--c-warning, #f59e0b)',
  error: 'var(--c-danger, #ef4444)',
}

const CONTAINER_STYLE = {
  position: 'fixed',
  zIndex: 10000,
  display: 'flex',
  flexDirection: 'column',
  gap: '8px',
  maxWidth: 'min(380px, calc(100vw - 32px))',
  pointerEvents: 'none',
}

const ITEM_BASE_STYLE = {
  pointerEvents: 'auto',
  display: 'flex',
  alignItems: 'flex-start',
  gap: '10px',
  padding: '10px 12px',
  borderRadius: '8px',
  border: '1px solid var(--c-border-1, rgba(128, 128, 128, 0.28))',
  borderInlineStartWidth: '4px',
  background: 'var(--c-surface-2, #1f2430)',
  color: 'var(--c-text-1, #f3f4f6)',
  boxShadow: '0 10px 28px var(--shadow-color-6, rgba(0, 0, 0, 0.32))',
  fontSize: '0.875rem',
  lineHeight: 1.4,
}

const BODY_STYLE = {
  flex: 1,
  minWidth: 0,
  overflowWrap: 'anywhere',
}

const TITLE_STYLE = {
  fontWeight: 600,
  marginBottom: '2px',
}

const CLOSE_BUTTON_STYLE = {
  flexShrink: 0,
  border: 'none',
  background: 'transparent',
  color: 'inherit',
  opacity: 0.7,
  cursor: 'pointer',
  padding: '0 4px',
  fontSize: '1rem',
  lineHeight: 1,
}

export default function NotifyHost() {
  const notifications = useSyncExternalStore(
    subscribeNotifications,
    getNotifications,
    getNotifications,
  )
  const { t } = useTranslation()

  if (notifications.length === 0) return null

  return (
    <div className="notify-host" style={CONTAINER_STYLE} aria-label={t('Notifications')}>
      {notifications.map((item) => {
        const isError = item.level === 'error'
        const accent = LEVEL_ACCENTS[item.level] || LEVEL_ACCENTS.info
        return (
          <div
            key={item.id}
            role={isError ? 'alert' : 'status'}
            aria-live={isError ? 'assertive' : 'polite'}
            style={{ ...ITEM_BASE_STYLE, borderInlineStartColor: accent }}
          >
            <div style={BODY_STYLE}>
              {item.title && <div style={TITLE_STYLE}>{t(item.title)}</div>}
              <div>{t(item.message)}</div>
            </div>
            <button
              type="button"
              style={CLOSE_BUTTON_STYLE}
              aria-label={t('Dismiss')}
              onClick={() => dismissNotification(item.id)}
            >
              ×
            </button>
          </div>
        )
      })}
    </div>
  )
}
