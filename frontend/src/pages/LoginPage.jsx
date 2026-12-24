import { apiFetch } from '../utils/api'
import { waitUnlessAborted } from '../utils/waitUnlessAborted.js'
import { onboardingLanguage, setTempAccountForm } from '../utils/setupSession'
import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { hydrateAccountSession } from '../utils/accountStorage.js'
import { openExternalUrl, copyTextToClipboard } from '../utils/externalLinks.js'
import {
    buildAutoConfigCandidates,
    detectProviderForEmail,
    diagnoseConnectionError,
    formatSecurityModeLabel,
    getDefaultPortForSecurity,
    getPortSecurityMismatchHint,
    getRemotePlaintextWarning,
    resolveSafeSecurityMode,
} from '../utils/providerAutoconfig.js'
import LanguageSelector from '../components/LanguageSelector.jsx'
import { MicrosoftIcon, MicrosoftOAuthDialog, useMicrosoftOAuth } from '../components/MicrosoftOAuth.jsx'
import {
    SetupWizardStepper,
    ProviderQuickFillBanner,
    ConnectionTestFeedback,
} from './setup/SetupWizardStepper.jsx'
import { useNestedFocusTrap } from './settings/settingsShared.jsx'
import './LoginPage.css'

const DEFAULT_FORM_DATA = {
    email: '',
    displayName: '',
    imapServer: '',
    imapPort: '',
    smtpServer: '',
    smtpPort: '',
    password: '',
    sslMode: 'SSL',
    smtpSslMode: 'STARTTLS',
}

function cloneFormData(data = {}) {
    return { ...DEFAULT_FORM_DATA, ...data }
}

function hasConnectionDetails(data) {
    return Boolean(
        data.imapServer
        || data.imapPort
        || data.smtpServer
        || data.smtpPort
        || data.password,
    )
}

function LoginPage() {
    const { t, i18n } = useTranslation()
    const navigate = useNavigate()
    const location = useLocation()
    const passwordRef = useRef(null)
    const [loading, setLoading] = useState(false)
    const [loadingText] = useState(t('Testing Connection and Authentication...'))
    const [responseMessage, setResponseMessage] = useState(null)
    const [accounts, setAccounts] = useState([])
    const [showAccounts, setShowAccounts] = useState(false)
    const [screenMode, setScreenMode] = useState(() => {
        const fromState = location?.state?.formData
        if (fromState && typeof fromState === 'object' && hasConnectionDetails(fromState)) {
            return 'manual'
        }
        return 'auto'
    })
    const [configMode, setConfigMode] = useState(() => {
        const fromState = location?.state?.formData
        if (fromState && typeof fromState === 'object' && hasConnectionDetails(fromState)) {
            return 'manual'
        }
        return 'auto'
    })
    const [autoCandidates, setAutoCandidates] = useState([])
    const [activeAutoIndex, setActiveAutoIndex] = useState(0)
    const [passwordVisible, setPasswordVisible] = useState(false)
    const [connectionTest, setConnectionTest] = useState({
        status: 'idle',
        diagnosis: null,
        detail: '',
    })
    const [googleBusy, setGoogleBusy] = useState(false)
    // The Google consent URL is shown to the user rather than opened for them,
    // so they can see where they are being sent before they go.
    const [googleAuthUrl, setGoogleAuthUrl] = useState(null)
    const [googleLinkCopied, setGoogleLinkCopied] = useState(false)
    const [googleLinkError, setGoogleLinkError] = useState(false)
    const googleRequestRef = useRef(null)
    const googleDialogRef = useRef(null)
    const setupRequestRef = useRef(null)
    const microsoftTitle = t('Sign in with Microsoft')
    const microsoft = useMicrosoftOAuth({
        language: i18n.resolvedLanguage || i18n.language,
        onSuccess: (account) => {
            hydrateAccountSession(account)
            navigate('/dashboard')
        },
    })

    const handleMicrosoftSignIn = () => {
        if (googleRequestRef.current || setupRequestRef.current || microsoft.flow) return
        setResponseMessage(null)
        void microsoft.start()
    }

    const [formData, setFormData] = useState(() => {
        const fromState = location?.state?.formData
        if (fromState && typeof fromState === 'object') {
            return cloneFormData(fromState)
        }
        return cloneFormData()
    })

    const clearDraft = useCallback(() => {
        // Draft persistence is intentionally disabled.
    }, [])

    useEffect(() => {
        const controller = new AbortController()
        const { signal } = controller
        // This request is read-only and only populates the current login screen.
        apiFetch('/api/auth/accounts', { signal })
            .then((response) => {
                if (!response.ok) throw new Error('Failed to load accounts')
                return response.json()
            })
            .then((data) => {
                if (signal.aborted) return
                const registered = Array.isArray(data.accounts) ? data.accounts : []
                setAccounts(registered)
                setShowAccounts(registered.length > 0)
            })
            .catch((error) => {
                if (!signal.aborted) console.error('Error loading accounts:', error)
            })
        return () => {
            controller.abort()
            googleRequestRef.current?.abort()
            setupRequestRef.current?.abort()
        }
    }, [])

    useEffect(() => {
        if (passwordVisible) passwordRef.current?.focus()
    }, [passwordVisible, screenMode, configMode])

    const applyCandidate = useCallback((candidate) => {
        if (!candidate) {
            return
        }

        setFormData((prev) => ({
            ...prev,
            imapServer: candidate.imapServer,
            imapPort: candidate.imapPort,
            smtpServer: candidate.smtpServer,
            smtpPort: candidate.smtpPort,
            sslMode: resolveSafeSecurityMode(
                candidate.sslMode,
                candidate.imapPort,
                candidate.imapServer,
            ),
            smtpSslMode: resolveSafeSecurityMode(
                candidate.smtpSslMode,
                candidate.smtpPort,
                candidate.smtpServer,
            ),
        }))
    }, [])

    const handleInputChange = (e) => {
        const { name, value } = e.target
        setConnectionTest((prev) => (prev.status === 'idle' ? prev : { status: 'idle', diagnosis: null, detail: '' }))
        setFormData((prev) => {
            const next = { ...prev, [name]: value }
            if (name === 'sslMode' && !String(prev.imapPort || '').trim()) {
                next.imapPort = getDefaultPortForSecurity('imap', value)
            }
            if (name === 'smtpSslMode' && !String(prev.smtpPort || '').trim()) {
                next.smtpPort = getDefaultPortForSecurity('smtp', value)
            }
            return next
        })
    }

    const handleQuickFillProvider = useCallback((candidate) => {
        if (!candidate) return
        setResponseMessage(null)
        setConnectionTest({ status: 'idle', diagnosis: null, detail: '' })
        applyCandidate(candidate)
        if (screenMode !== 'manual') {
            const candidates = buildAutoConfigCandidates(formData.email)
            setAutoCandidates(candidates.length ? candidates : [candidate])
            setActiveAutoIndex(0)
            setScreenMode('auto')
            setConfigMode('auto')
            setPasswordVisible(false)
        }
    }, [applyCandidate, formData.email, screenMode])

    const handleRegisteredAccountOpen = (account) => {
        if (googleRequestRef.current || setupRequestRef.current || microsoft.isRunning() || microsoft.flow) return
        hydrateAccountSession(account)
        clearDraft()
        navigate('/dashboard')
    }

    const handleGoogleSignIn = async () => {
        if (googleRequestRef.current || setupRequestRef.current || microsoft.isRunning() || microsoft.flow) return
        const controller = new AbortController()
        googleRequestRef.current = controller
        const { signal } = controller
        setResponseMessage(null)
        setGoogleBusy(true)

        try {
            const beginResp = await apiFetch('/api/oauth/google/begin', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: '{}',
                signal,
            })
            const beginData = await beginResp.json().catch(() => ({}))

            if (signal.aborted) return
            if (!beginResp.ok || !beginData.flow_id || !beginData.auth_url) {
                setResponseMessage({
                    type: 'error',
                    text:
                        beginData.message ||
                        t('Google sign-in is not available. Please try again.'),
                })
                return
            }

            const flowId = beginData.flow_id
            // Show the consent link instead of opening it. The backend's
            // redirect catcher is already listening, so polling can start now —
            // whether the user opens the link from here or pastes it into a
            // browser themselves, the same loopback finishes the flow.
            setGoogleLinkCopied(false)
            setGoogleLinkError(false)
            setGoogleAuthUrl(beginData.auth_url)

            // Poll the backend until the loopback exchange completes. The
            // backend enforces its own timeout; we cap polling to ~5 minutes.
            const deadline = Date.now() + 5 * 60 * 1000
            while (Date.now() <= deadline) {
                if (!await waitUnlessAborted(1500, signal)) return

                const statusResp = await apiFetch(
                    `/api/oauth/google/status/${encodeURIComponent(flowId)}`,
                    { signal },
                )
                const statusData = await statusResp.json().catch(() => ({}))
                if (signal.aborted) return

                if (statusResp.ok && statusData.status === 'pending') continue
                if (statusResp.ok && statusData.status === 'ready') {
                    const gmailForm = {
                        email: statusData.email || '',
                        displayName: statusData.display_name || statusData.email || '',
                        imapServer: 'imap.gmail.com',
                        imapPort: '993',
                        smtpServer: 'smtp.gmail.com',
                        smtpPort: '465',
                        password: '',
                        sslMode: 'SSL',
                        smtpSslMode: 'SSL',
                        provider: 'gmail',
                        flowId,
                    }
                    setTempAccountForm(gmailForm)
                    // Keep the language detected on first launch (e.g. Turkish) instead of
                    // overwriting it with 'en' when no explicit choice was made yet.
                    localStorage.setItem('temp_language', onboardingLanguage())
                    clearDraft()
                    setGoogleAuthUrl(null)
                    navigate('/theme')
                    return
                }
                // 'error' or 'unknown'
                throw new Error(
                    statusData.message || t('Google sign-in failed. Please try again.'),
                )
            }
            throw new Error(t('Google sign-in timed out. Please try again.'))
        } catch (err) {
            if (signal.aborted) return
            setGoogleAuthUrl(null)
            setResponseMessage({
                type: 'error',
                text: err?.message || t('Google sign-in failed. Please try again.'),
            })
        } finally {
            if (googleRequestRef.current === controller && !signal.aborted) {
                googleRequestRef.current = null
                setGoogleBusy(false)
            }
        }
    }

    const handleGoogleLink = async (action) => {
        const request = googleRequestRef.current
        if (!googleAuthUrl || !request || request.signal.aborted) return
        setGoogleLinkError(false)
        try {
            if (action === 'open') {
                await openExternalUrl(googleAuthUrl, { throwOnError: true })
            } else {
                setGoogleLinkCopied(false)
                await copyTextToClipboard(googleAuthUrl, { throwOnError: true })
            }
            if (googleRequestRef.current !== request || request.signal.aborted) return
            if (action === 'copy') {
                setGoogleLinkCopied(true)
                return
            }
            setGoogleAuthUrl(null)
            setResponseMessage({
                type: 'info',
                text: t('Complete sign-in in your browser, then return here…'),
            })
        } catch {
            if (googleRequestRef.current === request && !request.signal.aborted) setGoogleLinkError(true)
        }
    }

    const handleGoogleCancel = () => {
        googleRequestRef.current?.abort()
        googleRequestRef.current = null
        setGoogleAuthUrl(null)
        setGoogleLinkCopied(false)
        setGoogleBusy(false)
        setResponseMessage(null)
    }

    useNestedFocusTrap(googleDialogRef, Boolean(googleAuthUrl), handleGoogleCancel)

    const handleManualSetup = () => {
        setResponseMessage(null)
        setScreenMode('manual')
        setConfigMode('manual')
        setPasswordVisible(false)
    }

    const handleAutoSetup = async () => {
        const email = formData.email.trim()
        if (!email || !email.includes('@')) {
            setResponseMessage({
                type: 'error',
                text: t('Enter a valid email address first.'),
            })
            return
        }

        const candidates = buildAutoConfigCandidates(email)
        setResponseMessage(null)
        setLoading(true)

        if (!candidates.length) {
            setAutoCandidates([])
            setActiveAutoIndex(0)
            setFormData((prev) => ({
                ...prev,
                imapServer: '',
                imapPort: '',
                smtpServer: '',
                smtpPort: '',
                password: '',
                sslMode: 'SSL',
                smtpSslMode: 'STARTTLS',
            }))
            setScreenMode('manual')
            setConfigMode('manual')
            setPasswordVisible(false)
            setLoading(false)
            return
        }

        setFormData((prev) => ({
            ...prev,
            imapServer: '',
            imapPort: '',
            smtpServer: '',
            smtpPort: '',
            password: '',
            sslMode: 'SSL',
            smtpSslMode: 'STARTTLS',
        }))
        setScreenMode('auto')
        setConfigMode('auto')
        setPasswordVisible(false)
        setAutoCandidates(candidates)
        setActiveAutoIndex(0)
        applyCandidate(candidates[0])
        setLoading(false)
    }

    const handlePickCandidate = (index) => {
        const candidate = autoCandidates[index]
        if (!candidate) {
            return
        }

        setActiveAutoIndex(index)
        setPasswordVisible(false)
        applyCandidate(candidate)
    }

    const handleEditConfiguration = () => {
        setScreenMode('manual')
        setConfigMode('manual')
        setPasswordVisible(false)
    }

    const handleReturnToLanding = () => {
        setResponseMessage(null)
        setScreenMode('landing')
        setConfigMode('manual')
        setPasswordVisible(false)
    }

    const handleRevealPassword = () => {
        setPasswordVisible(true)
    }

    const handleSubmit = async (e) => {
        e.preventDefault()
        if (setupRequestRef.current || googleRequestRef.current || microsoft.isRunning() || microsoft.flow) return

        if (screenMode === 'landing' || (screenMode === 'auto' && !activeAutoCandidate)) {
            await handleAutoSetup()
            return
        }

        if (!passwordVisible) {
            handleRevealPassword()
            return
        }

        setResponseMessage(null)
        setLoading(true)

        const effectiveSmtpSslMode =
            formData.smtpSslMode
            || resolveSafeSecurityMode('', formData.smtpPort, formData.smtpServer)

        setConnectionTest({
            status: 'testing',
            diagnosis: null,
            detail: `IMAP ${formData.imapServer}:${formData.imapPort} (${formatSecurityModeLabel(formData.sslMode)}) · SMTP ${formData.smtpServer}:${formData.smtpPort} (${formatSecurityModeLabel(effectiveSmtpSslMode)})`,
        })

        const retryForm = { ...formData, password: '', smtpSslMode: effectiveSmtpSslMode }
        const urlParams = new URLSearchParams()
        urlParams.append('EMAIL_ADDRESS', formData.email)
        urlParams.append('DISPLAY_NAME', formData.displayName)
        urlParams.append('IMAP_SERVER', formData.imapServer)
        urlParams.append('IMAP_PORT', formData.imapPort)
        urlParams.append('SMTP_SERVER', formData.smtpServer)
        urlParams.append('SMTP_PORT', formData.smtpPort)
        urlParams.append('PASSWORD', formData.password)
        urlParams.append('SSL_MODE', formData.sslMode)
        urlParams.append('SMTP_SSL_MODE', effectiveSmtpSslMode)

        const controller = new AbortController()
        setupRequestRef.current = controller
        const { signal } = controller
        try {
            const response = await apiFetch('/api/auth/setup', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: urlParams.toString(),
                signal,
            })

            const responseText = await response.text()
            if (signal.aborted) return
            let json = null

            try {
                json = JSON.parse(responseText)
            } catch {
                const diagnosis = diagnoseConnectionError(
                    t('Authorization failed. The server returned an error page.'),
                    formData,
                )
                setConnectionTest({ status: 'error', diagnosis, detail: '' })
                navigate('/not_auth', {
                    state: {
                        formData: retryForm,
                        errorMessage: t('Authorization failed. The server returned an error page.'),
                    },
                })
                return
            }

            if (!response.ok) {
                if (response.status === 409 && json.status === 'already_exists') {
                    setConnectionTest({ status: 'idle', diagnosis: null, detail: '' })
                    setResponseMessage({ type: 'already-exists', text: json.message })
                    return
                }
                if (response.status === 401 && json.status === 'failure') {
                    const diagnosis = diagnoseConnectionError(json.message, formData)
                    setConnectionTest({ status: 'error', diagnosis, detail: '' })
                    const enrichedMessage = diagnosis.hint
                        ? `${json.message || diagnosis.message} — ${diagnosis.hint}`
                        : (json.message || diagnosis.message)
                    navigate('/not_auth', {
                        state: {
                            formData: retryForm,
                            errorMessage: enrichedMessage,
                        },
                    })
                    return
                }
                throw json
            }

            setConnectionTest({
                status: 'success',
                diagnosis: null,
                detail: t('IMAP and SMTP settings verified. Continuing to personalization…'),
            })
            setTempAccountForm({ ...formData, smtpSslMode: effectiveSmtpSslMode })
            clearDraft()

            if (await waitUnlessAborted(500, signal)) navigate('/theme')
        } catch (error) {
            if (signal.aborted) return
            console.error('Error Details:', error)

            const diagnosis = diagnoseConnectionError(error, formData)
            setConnectionTest({ status: 'error', diagnosis, detail: '' })
            setResponseMessage(null)
        } finally {
            if (!signal.aborted) {
                setupRequestRef.current = null
                setLoading(false)
            }
        }
    }

    const activeAutoCandidate = autoCandidates[activeAutoIndex] || null
    const autoPasswordPromptVisible = screenMode === 'auto' && configMode === 'auto' && passwordVisible
    const manualPasswordPromptVisible = screenMode === 'manual' && configMode === 'manual' && passwordVisible
    const detectedProvider = useMemo(
        () => detectProviderForEmail(formData.email),
        [formData.email],
    )
    const presetAlreadyApplied = Boolean(
        detectedProvider?.recommended
        && formData.imapServer === detectedProvider.recommended.imapServer
        && String(formData.imapPort) === String(detectedProvider.recommended.imapPort)
        && formData.smtpServer === detectedProvider.recommended.smtpServer
        && String(formData.smtpPort) === String(detectedProvider.recommended.smtpPort)
        && formData.sslMode === detectedProvider.recommended.sslMode
        && (formData.smtpSslMode || 'STARTTLS') === detectedProvider.recommended.smtpSslMode,
    )
    const imapNoneWarning = getRemotePlaintextWarning(formData.imapServer, formData.sslMode, 'IMAP')
    const smtpNoneWarning = getRemotePlaintextWarning(
        formData.smtpServer,
        formData.smtpSslMode || 'STARTTLS',
        'SMTP',
    )
    const imapPortHint = getPortSecurityMismatchHint(formData.imapPort, formData.sslMode, 'imap')
    const smtpPortHint = getPortSecurityMismatchHint(
        formData.smtpPort,
        formData.smtpSslMode || 'STARTTLS',
        'smtp',
    )
    const wizardStep = useMemo(() => {
        if (passwordVisible || connectionTest.status === 'testing' || connectionTest.status === 'success') {
            return 3
        }
        if (screenMode === 'manual' || (screenMode === 'auto' && activeAutoCandidate)) {
            return 2
        }
        return 1
    }, [passwordVisible, connectionTest.status, screenMode, activeAutoCandidate])

    const oauthActions = (
        <div className="login-page__social-actions">
            <button type="button" className="shortcut-button shortcut-button--alt" onClick={handleGoogleSignIn} disabled={googleBusy || loading || Boolean(microsoft.flow)}>
                <img src="/img/icon-google.png" alt="" className="button-icon" />
                {googleBusy ? t('Signing in…') : t('Continue with Google')}
            </button>
            <button type="button" className="shortcut-button shortcut-button--alt" onClick={handleMicrosoftSignIn} aria-disabled={Boolean(microsoft.flow)} disabled={googleBusy || loading}>
                <MicrosoftIcon />
                {microsoftTitle}
            </button>
        </div>
    )

    return (
        <div className="login-page">
            <div className="form-container">
                <LanguageSelector />
                <h2>{t('Email Account Settings')}</h2>
                <p className="login-page__subtitle">
                    {screenMode === 'landing'
                        ? t('Enter your name and email first, then choose how you want to continue.')
                        : t('We will help you find the mail server settings before asking for your password.')}
                </p>

                <SetupWizardStepper currentStep={wizardStep} />

                {loading && (
                    <div className="loading-overlay">
                        <div className="spinner" />
                        <p>{loadingText}</p>
                    </div>
                )}

                <form id="setupForm" onSubmit={handleSubmit}>
                    <div className="identity-card">
                        <div className="column-group">
                            <div className="column">
                                <div className="input-group">
                                    <label htmlFor="displayName">{t('Name')}</label>
                                    <input
                                        type="text"
                                        id="displayName"
                                                            name="displayName"
                                                            required
                                                            value={formData.displayName}
                                                            onChange={handleInputChange}
                                                        />
                                </div>
                            </div>
                            <div className="column">
                                <div className="input-group">
                                    <label htmlFor="email">{t('Email Address:')}</label>
                                                        <input
                                                            type="email"
                                                            id="email"
                                                            name="email"
                                                            required
                                                            value={formData.email}
                                                            onChange={handleInputChange}
                                                        />
                                </div>
                            </div>
                        </div>

                        {detectedProvider && !(screenMode === 'auto' && activeAutoCandidate) && (
                            <ProviderQuickFillBanner
                                provider={detectedProvider}
                                onApply={handleQuickFillProvider}
                                applied={presetAlreadyApplied}
                            />
                        )}

                        {screenMode === 'landing' && (
                            <div className="login-page__landing-actions">
                                <button type="submit" className="setup-primary-button" id="autoSetupButton">
                                    {t('Continue')}
                                </button>
                                <button type="button" className="text-link-button text-link-button--centered" onClick={handleManualSetup}>
                                    {t('Manual configuration')}
                                </button>
                            </div>
                        )}

                        {screenMode === 'auto' && !activeAutoCandidate && (
                            <div className="login-page__landing-actions">
                                <button
                                    type="button"
                                    className="setup-primary-button"
                                    id="autoSetupButton"
                                    onClick={handleAutoSetup}
                                    disabled={loading}
                                >
                                    {t('Continue')}
                                </button>
                                <button type="button" className="text-link-button text-link-button--centered" onClick={handleManualSetup}>
                                    {t('Manual configuration')}
                                </button>
                            </div>
                        )}

                        {(screenMode === 'landing' || (screenMode === 'auto' && !activeAutoCandidate)) && (
                            oauthActions
                        )}
                    </div>

                    {screenMode === 'manual' && (
                        <>
                            {configMode === 'manual' && (
                                <>
                                    <div className="section-block">
                                        <div className="section-block__header">
                                            <div>
                                                <p className="section-eyebrow">{t('Manual configuration')}</p>
                                                <h3>{t('Server settings')}</h3>
                                                <p className="section-description">
                                                    {t('Enter the IMAP and SMTP settings manually if you already know them.')}
                                                </p>
                                            </div>
                                        </div>

                                        <div className="manual-grid">
                                            <div className="column-group">
                                                <div className="column">
                                                    <div className="input-group">
                                                        <label htmlFor="imapServer">{t('IMAP Server:')}</label>
                                                        <input
                                                            type="text"
                                                            id="imapServer"
                                                            name="imapServer"
                                                            required
                                                            value={formData.imapServer}
                                                            onChange={handleInputChange}
                                                        />
                                                    </div>
                                                </div>
                                                <div className="column">
                                                    <div className="input-group">
                                                        <label htmlFor="imapPort">{t('IMAP Port:')}</label>
                                                        <input
                                                            type="number"
                                                            id="imapPort"
                                                            name="imapPort"
                                                            step="1"
                                                            required
                                                            value={formData.imapPort}
                                                            onChange={handleInputChange}
                                                        />
                                                    </div>
                                                </div>
                                            </div>

                                            <div className="column-group">
                                                <div className="column">
                                                    <div className="input-group">
                                                        <label htmlFor="smtpServer">{t('SMTP Server:')}</label>
                                                        <input
                                                            type="text"
                                                            id="smtpServer"
                                                            name="smtpServer"
                                                            required
                                                            value={formData.smtpServer}
                                                            onChange={handleInputChange}
                                                        />
                                                    </div>
                                                </div>
                                                <div className="column">
                                                    <div className="input-group">
                                                        <label htmlFor="smtpPort">{t('SMTP Port:')}</label>
                                                        <input
                                                            type="number"
                                                            id="smtpPort"
                                                            name="smtpPort"
                                                            step="1"
                                                            required
                                                            value={formData.smtpPort}
                                                            onChange={handleInputChange}
                                                        />
                                                    </div>
                                                </div>
                                            </div>

                                            <div className="input-group">
                                                <label>{t('IMAP Encryption Mode:')}</label>
                                                <div className="radio-group">
                                                    {['SSL', 'STARTTLS', 'NONE'].map((mode) => (
                                                        <label key={`imap-${mode}`} className="radio-label">
                                                            <input
                                                                type="radio"
                                                                name="sslMode"
                                                                value={mode}
                                                                checked={formData.sslMode === mode}
                                                                onChange={handleInputChange}
                                                            />
                                                            {mode === 'SSL' ? 'SSL/TLS' : mode}
                                                        </label>
                                                    ))}
                                                </div>
                                                {imapNoneWarning && (
                                                    <div className="security-warning" role="alert" style={{ color: 'var(--c-warning-text)', fontSize: '0.85em', marginTop: '4px' }}>
                                                        {t(imapNoneWarning.message)}
                                                    </div>
                                                )}
                                                {!imapNoneWarning && imapPortHint && (
                                                    <div className="security-warning" style={{ color: 'var(--c-text-2)', fontSize: '0.83em', marginTop: '4px' }}>
                                                        {t(imapPortHint)}
                                                    </div>
                                                )}
                                            </div>

                                            <div className="input-group">
                                                <label>{t('SMTP Encryption Mode:')}</label>
                                                <div className="radio-group">
                                                    {['STARTTLS', 'SSL', 'NONE'].map((mode) => (
                                                        <label key={`smtp-${mode}`} className="radio-label">
                                                            <input
                                                                type="radio"
                                                                name="smtpSslMode"
                                                                value={mode}
                                                                checked={(formData.smtpSslMode || 'STARTTLS') === mode}
                                                                onChange={handleInputChange}
                                                            />
                                                            {mode === 'SSL' ? 'SSL/TLS' : mode}
                                                        </label>
                                                    ))}
                                                </div>
                                                {smtpNoneWarning && (
                                                    <div className="security-warning" role="alert" style={{ color: 'var(--c-warning-text)', fontSize: '0.85em', marginTop: '4px' }}>
                                                        {t(smtpNoneWarning.message)}
                                                    </div>
                                                )}
                                                {!smtpNoneWarning && smtpPortHint && (
                                                    <div className="security-warning" style={{ color: 'var(--c-text-2)', fontSize: '0.83em', marginTop: '4px' }}>
                                                        {t(smtpPortHint)}
                                                    </div>
                                                )}
                                            </div>

                                            {manualPasswordPromptVisible && (
                                                <div className="input-group">
                                                    <label htmlFor="password">{t('Password')}</label>
                                                    <input
                                                        ref={passwordRef}
                                                        type="password"
                                                        id="password"
                                                        name="password"
                                                        required
                                                        value={formData.password}
                                                        onChange={handleInputChange}
                                                    />
                                                </div>
                                            )}
                                        </div>

                                        <button type="submit" className="setup-primary-button" id="submitButton" disabled={loading || googleBusy || Boolean(microsoft.flow)}>
                                            {manualPasswordPromptVisible ? t('Save Settings and Test') : t('Continue')}
                                        </button>
                                    </div>

                                    <button
                                        type="button"
                                        className="text-link-button text-link-button--centered"
                                        onClick={handleReturnToLanding}
                                    >
                                        {t('Automatic configuration')}
                                    </button>
                                </>
                            )}

                            {configMode === 'manual' && oauthActions}
                        </>
                    )}

                    {screenMode === 'auto' && activeAutoCandidate && (
                        <div className="section-block">
                            <div className="section-block__header">
                                <div>
                                    <p className="section-eyebrow">{t('Automatic configuration')}</p>
                                    <h3>{t('Suggested configuration')}</h3>
                                    <p className="section-description">
                                        {t('Review the suggested settings and continue to enter your password.')}
                                    </p>
                                </div>
                                <button type="button" className="ghost-action-button" onClick={handleEditConfiguration}>
                                    {t('Edit configuration')}
                                </button>
                            </div>

                            <div className="config-preview-card">
                                <div className="config-preview-card__title">
                                    <span className="config-preview-card__badge">{t('Recommended')}</span>
                                    <strong>{activeAutoCandidate.providerLabel}</strong>
                                </div>
                                <div className="config-preview-grid">
                                    <div>
                                        <span>{t('IMAP Server:')}</span>
                                        <strong>{activeAutoCandidate.imapServer}</strong>
                                    </div>
                                    <div>
                                        <span>{t('IMAP Port:')}</span>
                                        <strong>{activeAutoCandidate.imapPort}</strong>
                                    </div>
                                    <div>
                                        <span>{t('SMTP Server:')}</span>
                                        <strong>{activeAutoCandidate.smtpServer}</strong>
                                    </div>
                                    <div>
                                        <span>{t('SMTP Port:')}</span>
                                        <strong>{activeAutoCandidate.smtpPort}</strong>
                                    </div>
                                    <div>
                                        <span>{t('IMAP Encryption Mode:')}</span>
                                        <strong>{formatSecurityModeLabel(activeAutoCandidate.sslMode)}</strong>
                                    </div>
                                    <div>
                                        <span>{t('SMTP Encryption Mode:')}</span>
                                        <strong>{formatSecurityModeLabel(activeAutoCandidate.smtpSslMode)}</strong>
                                    </div>
                                </div>
                                {activeAutoCandidate.appPasswordHint && (
                                    <p className="config-preview-card__source">
                                        {t(activeAutoCandidate.appPasswordHint)}
                                    </p>
                                )}
                                <p className="config-preview-card__source">
                                    {t('Source:')} {activeAutoCandidate.source}
                                </p>
                            </div>

                            {autoCandidates.length > 1 && (
                                <div className="candidate-pills">
                                    {autoCandidates.map((candidate, index) => (
                                        <button
                                            key={candidate.id}
                                            type="button"
                                            className={`candidate-pill ${index === activeAutoIndex ? 'active' : ''}`}
                                            onClick={() => handlePickCandidate(index)}
                                        >
                                            {candidate.providerLabel} · {t(candidate.label.toLowerCase().includes('alternate') ? 'Alternate' : 'Recommended')}
                                        </button>
                                    ))}
                                </div>
                            )}

                            {!autoPasswordPromptVisible ? (
                                <>
                                    <button type="button" className="setup-primary-button" onClick={handleRevealPassword}>
                                        {t('Continue')}
                                    </button>
                                    <button
                                        type="button"
                                        className="text-link-button text-link-button--centered"
                                        onClick={handleEditConfiguration}
                                    >
                                        {t('Manual configuration')}
                                    </button>
                                </>
                            ) : (
                                <>
                                    <div className="input-group auto-password-field">
                                        <label htmlFor="password">{t('Password')}</label>
                                        <input
                                            ref={passwordRef}
                                            type="password"
                                            id="password"
                                            name="password"
                                            required
                                            value={formData.password}
                                            onChange={handleInputChange}
                                        />
                                    </div>

                                    <button type="submit" className="setup-primary-button" id="submitButton" disabled={loading || googleBusy || Boolean(microsoft.flow)}>
                                        {t('Save Settings and Test')}
                                    </button>
                                    <button
                                        type="button"
                                        className="text-link-button text-link-button--centered"
                                        onClick={handleEditConfiguration}
                                    >
                                        {t('Manual configuration')}
                                    </button>
                                </>
                            )}
                        </div>
                    )}

                    <ConnectionTestFeedback
                        status={connectionTest.status}
                        diagnosis={connectionTest.diagnosis}
                        detail={connectionTest.detail}
                    />

                    {responseMessage && (
                        <div className={`response-message ${responseMessage.type}-message`} role={responseMessage.type === 'info' ? 'status' : 'alert'}>
                            {responseMessage.type === 'already-exists' ? (
                                <div className="already-exists-message">{responseMessage.text}</div>
                            ) : (
                                responseMessage.text
                            )}
                        </div>
                    )}
                </form>
            </div>

            {showAccounts && (
                <div className="registered-accounts-container" id="registeredAccountsContainer">
                    <div className="container-header">
                        <h3>{t('Registered Accounts')}</h3>
                        <button
                            type="button"
                            className="settings-btn"
                            title={t('Settings')}
                            onClick={() => navigate('/account-settings')}
                        >
                            {t('Settings')}
                        </button>
                    </div>
                    <div className="accounts-list">
                        {accounts.map((account) => (
                            <button
                                type="button"
                                key={account.account_id}
                                className="account-item clickable"
                                onClick={() => handleRegisteredAccountOpen(account)}
                            >
                                <strong>{account.display_name}</strong>
                                <span dir="ltr">{account.email_address}</span>
                            </button>
                        ))}
                    </div>
                </div>
            )}

            {microsoft.flow && (
                <MicrosoftOAuthDialog flow={microsoft.flow} cancel={microsoft.cancel} title={microsoftTitle} />
            )}

            {googleAuthUrl && (
                <div className="oauth-link-overlay">
                    <div ref={googleDialogRef} className="oauth-link-dialog" role="dialog" aria-modal="true" aria-labelledby="oauth-link-title">
                        <h3 id="oauth-link-title" className="oauth-link-dialog__title">
                            {t('Open this link to continue with Google')}
                        </h3>
                        <p className="oauth-link-dialog__hint">
                            {t(
                                'Check the address before you open it, or copy it into a browser you trust.',
                            )}
                        </p>
                        {/* The whole URL is shown — a truncated one cannot be checked. */}
                        <p className="oauth-link-dialog__url" dir="ltr">{googleAuthUrl}</p>
                        {googleLinkError && <p role="alert">{t('Google sign-in failed. Please try again.')}</p>}
                        <div className="oauth-link-dialog__actions">
                            <button
                                type="button"
                                className="oauth-link-dialog__button oauth-link-dialog__button--open"
                                onClick={() => void handleGoogleLink('open')}
                            >
                                {t('Open link')}
                            </button>
                            <button
                                type="button"
                                className="oauth-link-dialog__button"
                                onClick={() => void handleGoogleLink('copy')}
                            >
                                {googleLinkCopied ? t('Copied') : t('Copy')}
                            </button>
                            <button
                                type="button"
                                className="oauth-link-dialog__button"
                                onClick={handleGoogleCancel}
                            >
                                {t('Cancel')}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    )
}

export default LoginPage
