import { Component } from 'react'
import i18n from '../i18n'

const WRAPPER_STYLE = {
  minHeight: '100vh',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: '24px',
  background: 'var(--c-surface-1, #151821)',
  color: 'var(--c-text-1, #f3f4f6)',
  boxSizing: 'border-box',
}

const CARD_STYLE = {
  width: 'min(520px, 100%)',
  padding: '24px',
  borderRadius: '12px',
  border: '1px solid var(--c-border-1, rgba(128, 128, 128, 0.28))',
  background: 'var(--c-surface-2, #1f2430)',
  boxShadow: '0 20px 44px var(--shadow-color-6, rgba(0, 0, 0, 0.35))',
  display: 'grid',
  gap: '14px',
}

const TITLE_STYLE = {
  margin: 0,
  fontSize: '1.125rem',
  fontWeight: 600,
}

const DESC_STYLE = {
  margin: 0,
  fontSize: '0.9rem',
  lineHeight: 1.5,
  color: 'var(--c-text-2, #b8c0cc)',
}

const DETAILS_STYLE = {
  margin: 0,
  padding: '10px 12px',
  borderRadius: '6px',
  border: '1px solid var(--c-border-1, rgba(128, 128, 128, 0.24))',
  background: 'var(--c-surface-1, #151821)',
  fontSize: '0.78rem',
  lineHeight: 1.45,
  maxHeight: '180px',
  overflow: 'auto',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
}

const ACTIONS_STYLE = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: '8px',
  justifyContent: 'flex-end',
}

const BUTTON_STYLE = {
  font: 'inherit',
  fontSize: '0.875rem',
  padding: '8px 14px',
  borderRadius: '6px',
  border: '1px solid var(--c-border-1, rgba(128, 128, 128, 0.3))',
  background: 'var(--c-surface-1, #151821)',
  color: 'inherit',
  cursor: 'pointer',
}

const PRIMARY_BUTTON_STYLE = {
  ...BUTTON_STYLE,
  background: 'var(--c-primary, #3b82f6)',
  color: 'var(--c-primary-contrast, #ffffff)',
  borderColor: 'var(--c-primary, #3b82f6)',
}

function buildErrorDetails(error, errorInfo) {
  const parts = []
  if (error?.name || error?.message) {
    parts.push(`${error.name || 'Error'}: ${error.message || ''}`.trim())
  } else if (error != null) {
    parts.push(String(error))
  }
  if (error?.stack) {
    parts.push(error.stack)
  }
  if (errorInfo?.componentStack) {
    parts.push(`Component stack:${errorInfo.componentStack}`)
  }
  return parts.join('\n\n')
}

export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = {
      hasError: false,
      error: null,
      errorInfo: null,
      copied: false,
    }
    this.copyTimer = null
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error }
  }

  componentDidCatch(error, errorInfo) {
    this.setState({ errorInfo })
    console.error('[ErrorBoundary] Uncaught render error:', error, errorInfo)
  }

  componentWillUnmount() {
    if (this.copyTimer) {
      clearTimeout(this.copyTimer)
      this.copyTimer = null
    }
  }

  handleReload = () => {
    if (typeof window !== 'undefined' && window.location) {
      window.location.reload()
    }
  }

  handleRetry = () => {
    this.setState({ hasError: false, error: null, errorInfo: null, copied: false })
  }

  handleCopyDetails = async () => {
    const details = buildErrorDetails(this.state.error, this.state.errorInfo)
    if (!details) return

    let succeeded = false
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(details)
        succeeded = true
      }
    } catch {
      succeeded = false
    }

    if (!succeeded && typeof document !== 'undefined') {
      try {
        const textarea = document.createElement('textarea')
        textarea.value = details
        textarea.setAttribute('readonly', '')
        textarea.style.position = 'fixed'
        textarea.style.opacity = '0'
        document.body.appendChild(textarea)
        textarea.select()
        succeeded = document.execCommand('copy')
        document.body.removeChild(textarea)
      } catch {
        succeeded = false
      }
    }

    if (succeeded) {
      this.setState({ copied: true })
      if (this.copyTimer) clearTimeout(this.copyTimer)
      this.copyTimer = setTimeout(() => {
        this.setState({ copied: false })
        this.copyTimer = null
      }, 2500)
    }
  }

  render() {
    if (!this.state.hasError) {
      return this.props.children
    }

    const t = (key) => (typeof i18n?.t === 'function' ? i18n.t(key) : key)
    const details = buildErrorDetails(this.state.error, this.state.errorInfo)

    return (
      <div style={WRAPPER_STYLE} role="alert">
        <div style={CARD_STYLE}>
          <h1 style={TITLE_STYLE}>{t('Something went wrong')}</h1>
          <p style={DESC_STYLE}>
            {t('An unexpected error occurred while rendering this view. You can reload the app or copy the error details.')}
          </p>
          {details && <pre style={DETAILS_STYLE}>{details}</pre>}
          <div style={ACTIONS_STYLE}>
            <button type="button" style={BUTTON_STYLE} onClick={this.handleCopyDetails}>
              {this.state.copied ? t('Copied') : t('Copy error details')}
            </button>
            <button type="button" style={BUTTON_STYLE} onClick={this.handleRetry}>
              {t('Try again')}
            </button>
            <button type="button" style={PRIMARY_BUTTON_STYLE} onClick={this.handleReload}>
              {t('Reload')}
            </button>
          </div>
        </div>
      </div>
    )
  }
}
