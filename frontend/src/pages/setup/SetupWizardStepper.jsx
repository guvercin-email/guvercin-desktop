import { useTranslation } from 'react-i18next'
import { formatSecurityModeLabel } from '../../utils/providerAutoconfig.js'
import './SetupWizardStepper.css'

export const SETUP_WIZARD_STEPS = Object.freeze([
    { number: 1, key: 'email', label: 'Email & Provider' },
    { number: 2, key: 'server', label: 'Server & Security' },
    { number: 3, key: 'test', label: 'Connection Test' },
    { number: 4, key: 'sync', label: 'Sync Preferences' },
    { number: 5, key: 'ready', label: 'Ready' },
])

export function SetupWizardStepper({ currentStep = 1, compact = false }) {
    const { t } = useTranslation()
    const active = Math.min(Math.max(Number(currentStep) || 1, 1), SETUP_WIZARD_STEPS.length)

    return (
        <nav
            className={`setup-stepper ${compact ? 'setup-stepper--compact' : ''}`}
            aria-label={t('Account setup progress')}
        >
            <ol className="setup-stepper__list">
                {SETUP_WIZARD_STEPS.map((step) => {
                    const isCompleted = step.number < active
                    const isActive = step.number === active
                    const stateClass = isCompleted
                        ? 'is-completed'
                        : isActive
                            ? 'is-active'
                            : 'is-upcoming'

                    return (
                        <li
                            key={step.key}
                            className={`setup-stepper__item ${stateClass}`}
                            aria-current={isActive ? 'step' : undefined}
                        >
                            <span className="setup-stepper__badge" aria-hidden="true">
                                {isCompleted ? '✓' : step.number}
                            </span>
                            <span className="setup-stepper__label">
                                {t(step.label)}
                            </span>
                        </li>
                    )
                })}
            </ol>
        </nav>
    )
}

export function ProviderQuickFillBanner({
    provider,
    onApply,
    applied = false,
}) {
    const { t } = useTranslation()

    if (!provider || !provider.recommended) {
        return null
    }

    const rec = provider.recommended

    return (
        <div
            className="provider-quickfill"
            role="region"
            aria-label={t('Detected email provider')}
        >
            <div className="provider-quickfill__top">
                <div className="provider-quickfill__heading">
                    <span className="provider-quickfill__pill">
                        {t('Provider detected')}
                    </span>
                    <strong className="provider-quickfill__name">
                        {provider.providerLabel}
                    </strong>
                </div>
                {typeof onApply === 'function' && (
                    <button
                        type="button"
                        className={`provider-quickfill__apply ${applied ? 'is-applied' : ''}`}
                        onClick={() => onApply(rec)}
                    >
                        {applied ? t('Preset applied') : t('Quick-fill settings')}
                    </button>
                )}
            </div>

            <div className="provider-quickfill__summary">
                <span>
                    <strong>IMAP:</strong> {rec.imapServer}:{rec.imapPort} ({formatSecurityModeLabel(rec.sslMode)})
                </span>
                <span>
                    <strong>SMTP:</strong> {rec.smtpServer}:{rec.smtpPort} ({formatSecurityModeLabel(rec.smtpSslMode)})
                </span>
            </div>

            {provider.appPasswordHint && (
                <p className="provider-quickfill__hint">
                    {t(provider.appPasswordHint)}
                </p>
            )}
        </div>
    )
}

export function ConnectionTestFeedback({ status, diagnosis, detail }) {
    const { t } = useTranslation()

    if (!status || status === 'idle') {
        return null
    }

    if (status === 'testing') {
        return (
            <div
                className="connection-feedback connection-feedback--testing"
                role="status"
                aria-live="polite"
            >
                <span className="connection-feedback__dot" aria-hidden="true" />
                <div>
                    <strong>{t('Testing IMAP & SMTP connection…')}</strong>
                    {detail && <p className="connection-feedback__detail">{detail}</p>}
                </div>
            </div>
        )
    }

    if (status === 'success') {
        return (
            <div
                className="connection-feedback connection-feedback--success"
                role="status"
                aria-live="polite"
            >
                <span className="connection-feedback__icon" aria-hidden="true">✓</span>
                <div>
                    <strong>{t('Connection verified')}</strong>
                    <p className="connection-feedback__detail">
                        {detail || t('IMAP and SMTP settings look good. Continuing to personalization…')}
                    </p>
                </div>
            </div>
        )
    }

    if (status === 'error' && diagnosis) {
        return (
            <div
                className="connection-feedback connection-feedback--error"
                role="alert"
                aria-live="assertive"
            >
                <span className="connection-feedback__icon" aria-hidden="true">!</span>
                <div>
                    <strong>{t(diagnosis.title)}</strong>
                    {diagnosis.message && (
                        <p className="connection-feedback__detail">{diagnosis.message}</p>
                    )}
                    {diagnosis.hint && (
                        <p className="connection-feedback__hint">{t(diagnosis.hint)}</p>
                    )}
                </div>
            </div>
        )
    }

    return null
}

export default SetupWizardStepper
