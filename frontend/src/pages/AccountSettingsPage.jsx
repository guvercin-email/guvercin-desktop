import { useNestedFocusTrap } from './settings/settingsShared.jsx'
import React, { useState, useEffect, useCallback, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { apiFetch } from '../utils/api'
import {
    isDefaultMailClient,
    setAsDefaultMailClient,
    markDefaultPromptShown,
} from '../utils/defaultMailClient.js'
import {
    isFileContextMenuRegistered,
    setFileContextMenuRegistered,
} from '../utils/fileContextMenu.js'
import { clearAccountData } from '../utils/accountStorage.js'
import { MicrosoftReconnect } from '../components/MicrosoftOAuth.jsx'
import { getAccountProvider, isOAuthAccount } from '../components/accountProvider.js'
import './AccountSettingsPage.css'

function AccountSettingsPage() {
    const { t } = useTranslation()
    const navigate = useNavigate()
    const desktop = '__TAURI_INTERNALS__' in window
    const deleteDialogRef = useRef(null)
    const goBack = () => {
        if (window.history.state?.idx > 0) navigate(-1)
        else navigate('/account-select', { replace: true })
    }

    const [accounts, setAccounts] = useState([])
    const [loading, setLoading] = useState(true)
    const [error, setError] = useState(null)

    // Modal state
    const [deleteCandidate, setDeleteCandidate] = useState(null)
    const [deletePassword, setDeletePassword] = useState('')
    const [deleteError, setDeleteError] = useState(null)
    const [isDeleting, setIsDeleting] = useState(false)

    // Default mail client state
    const [isDefaultMail, setIsDefaultMail] = useState(false)
    const [isSettingDefault, setIsSettingDefault] = useState(false)
    // Windows hands the final choice to the user, and some Linux desktops only
    // pick the change up after a re-login — so whatever the OS said is shown.
    const [defaultMailNotice, setDefaultMailNotice] = useState('')

    const refreshDefaultMail = useCallback(async () => {
        setIsDefaultMail(await isDefaultMailClient())
    }, [])

    useEffect(() => {
        refreshDefaultMail()
    }, [refreshDefaultMail])

    const handleSetDefaultMail = useCallback(async () => {
        setIsSettingDefault(true)
        setDefaultMailNotice('')
        try {
            const outcome = await setAsDefaultMailClient()
            markDefaultPromptShown()
            await refreshDefaultMail()
            if (!outcome.isDefault && outcome.message) {
                setDefaultMailNotice(outcome.message)
            }
        } finally {
            setIsSettingDefault(false)
        }
    }, [refreshDefaultMail])

    // "Send with guvercin" in the file manager.
    const [hasContextMenu, setHasContextMenu] = useState(false)
    const [isChangingContextMenu, setIsChangingContextMenu] = useState(false)
    const [contextMenuNotice, setContextMenuNotice] = useState('')

    const refreshContextMenu = useCallback(async () => {
        setHasContextMenu(await isFileContextMenuRegistered())
    }, [])

    useEffect(() => {
        refreshContextMenu()
    }, [refreshContextMenu])

    const handleToggleContextMenu = useCallback(async () => {
        setIsChangingContextMenu(true)
        setContextMenuNotice('')
        try {
            const outcome = await setFileContextMenuRegistered(!hasContextMenu)
            if (!outcome.ok && outcome.message) setContextMenuNotice(outcome.message)
            await refreshContextMenu()
        } finally {
            setIsChangingContextMenu(false)
        }
    }, [hasContextMenu, refreshContextMenu])

    const accountsRequest = useRef(null)
    const fetchAccounts = useCallback(async () => {
        accountsRequest.current?.abort()
        const controller = new AbortController()
        accountsRequest.current = controller
        const { signal } = controller
        setLoading(true)
        setError(null)
        try {
            const response = await apiFetch('/api/auth/accounts', { signal, cache: 'no-store' })
            if (!response.ok) throw new Error('Failed to fetch accounts')
            const data = await response.json()
            if (!signal.aborted) setAccounts(Array.isArray(data.accounts) ? data.accounts : [])
        } catch (err) {
            if (!signal.aborted) setError(err.message)
        } finally {
            if (!signal.aborted) setLoading(false)
        }
    }, [])

    useEffect(() => {
        void fetchAccounts()
        return () => accountsRequest.current?.abort()
    }, [fetchAccounts])

    const handleDeleteClick = (account) => {
        setDeleteCandidate(account)
        setDeletePassword('')
        setDeleteError(null)
    }

    const cancelDelete = () => {
        setDeleteCandidate(null)
        setDeletePassword('')
        setDeleteError(null)
    }

    useNestedFocusTrap(deleteDialogRef, Boolean(deleteCandidate), () => {
        if (!isDeleting) cancelDelete()
    })

    const confirmDelete = async (e) => {
        e.preventDefault()
        if (!deleteCandidate || isDeleting) return

        setIsDeleting(true)
        setDeleteError(null)

        try {
            const res = await apiFetch(`/api/account/${deleteCandidate.account_id}`, {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password: deletePassword }),
            })

            const json = await res.json()
            if (!res.ok) {
                throw new Error(json.message || json.error || 'Failed to delete account')
            }

            // Success
            clearAccountData(deleteCandidate.account_id)
            await fetchAccounts()
            setDeleteCandidate(null)
        } catch (err) {
            let msg = err.message
            if (msg.includes('Incorrect password')) {
                msg = t('Incorrect password')
            }
            setDeleteError(msg)
        } finally {
            setIsDeleting(false)
        }
    }

    return (
        <div className="account-settings-page">
            <div className="asp-container">
                <header className="asp-header">
                    <button type="button" className="asp-back-btn" onClick={goBack}>
                        <svg aria-hidden="true" className="rtl-flip" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <line x1="19" y1="12" x2="5" y2="12"></line>
                            <polyline points="12 19 5 12 12 5"></polyline>
                        </svg>
                        {t('Back')}
                    </button>
                    <h2>{t('Settings')}</h2>
                </header>

                <div className="asp-content">
                    {/* Account Manager Section */}
                    <section className="asp-section">
                        <h3 className="asp-section-title">{t('Account Manager')}</h3>
                        {loading ? (
                            <div className="asp-loading">
                                <div className="asp-spinner"></div>
                                <p>{t('Loading accounts...')}</p>
                            </div>
                        ) : error ? (
                            <div className="asp-error-state">
                                <p>{error}</p>
                                <button type="button" className="asp-btn" onClick={fetchAccounts}>{t('Try again')}</button>
                            </div>
                        ) : accounts.length === 0 ? (
                            <div className="asp-empty-state">
                                <p>{t('No accounts found.')}</p>
                            </div>
                        ) : (
                            <ul className="asp-account-list">
                                {accounts.map(acc => (
                                    <li key={acc.account_id} className="asp-account-item">
                                        <div className="asp-account-info">
                                            <div className="asp-account-name">{acc.display_name}</div>
                                            <div className="asp-account-email">{acc.email_address}</div>
                                            {getAccountProvider(acc) === 'microsoft' && <div>{t('Microsoft OAuth')}</div>}
                                        </div>
                                        {getAccountProvider(acc) === 'microsoft' && (
                                            <MicrosoftReconnect accountId={acc.account_id} className="asp-btn" />
                                        )}
                                        <button
                                            type="button"
                                            className="asp-delete-btn"
                                            title={t('Delete Account')}
                                            onClick={() => handleDeleteClick(acc)}
                                        >
                                            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                                <polyline points="3 6 5 6 21 6"></polyline>
                                                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                                            </svg>
                                        </button>
                                    </li>
                                ))}
                            </ul>
                        )}
                    </section>

                    {/* General Section */}
                    <section className="asp-section">
                        <h3 className="asp-section-title">{t('General')}</h3>
                        <div className="asp-advanced-group">
                            <h4 className="asp-advanced-title">{t('Default Email App')}</h4>
                            <p className="asp-advanced-description">
                                {isDefaultMail
                                    ? t('guvercin is your default email app. Email links (mailto:) open in guvercin.')
                                    : t('Make guvercin your default email app so email links (mailto:) open in guvercin.')}
                            </p>
                            <button
                                type="button"
                                className="asp-btn"
                                onClick={handleSetDefaultMail}
                                disabled={!desktop || isSettingDefault || isDefaultMail}
                            >
                                {isDefaultMail
                                    ? t('Default Email App')
                                    : isSettingDefault
                                        ? t('Setting...')
                                        : t('Make Default Email App')}
                            </button>
                            {defaultMailNotice && (
                                <p className="asp-advanced-description" role="status">
                                    {defaultMailNotice}
                                </p>
                            )}
                        </div>
                        <div className="asp-advanced-group">
                            <h4 className="asp-advanced-title">{t('Send with guvercin')}</h4>
                            <p className="asp-advanced-description">
                                {hasContextMenu
                                    ? t('Right-click a file in your file manager to start a message with it attached.')
                                    : t("Add guvercin to your file manager's right-click menu.")}
                            </p>
                            <button
                                type="button"
                                className="asp-btn"
                                onClick={handleToggleContextMenu}
                                disabled={!desktop || isChangingContextMenu}
                            >
                                {isChangingContextMenu
                                    ? t('Setting...')
                                    : hasContextMenu
                                        ? t('Remove from file manager')
                                        : t('Add to file manager')}
                            </button>
                            {contextMenuNotice && (
                                <p className="asp-advanced-description" role="status">
                                    {contextMenuNotice}
                                </p>
                            )}
                        </div>
                        {!desktop && <p className="asp-advanced-description">{t('Only available in the desktop app.')}</p>}
                    </section>

                    <section className="asp-section">
                        <h3 className="asp-section-title">{t('Uninstall')}</h3>
                        <button type="button" className="asp-btn-uninstall" onClick={() => navigate('/settings?panel=uninstall')}>
                            {t('Uninstall guvercin')}
                        </button>
                    </section>
                </div>
            </div>

            {deleteCandidate && (
                <div className="asp-modal-overlay" onClick={() => { if (!isDeleting) cancelDelete() }}>
                    <div ref={deleteDialogRef} className="asp-modal" role="dialog" aria-modal="true" aria-label={t('Delete Account')} aria-describedby="asp-delete-warning" onClick={(event) => event.stopPropagation()}>
                        <h3 className="asp-modal-title">{t('Delete Account')}</h3>
                        <p id="asp-delete-warning" className="asp-modal-warning">
                            {t('Are you sure you want to delete')} <strong>{deleteCandidate.email_address}</strong>?
                            <br/><br/>
                            {t('This will permanently erase all local data for this account from your PC. This action cannot be undone.')}
                        </p>

                        <form onSubmit={confirmDelete} className="asp-modal-form">
                            {!isOAuthAccount(deleteCandidate) && (
                                <div className="asp-input-group">
                                    <label htmlFor="delete-pwd">{t('Enter password to confirm:')}</label>
                                    <input
                                        id="delete-pwd"
                                        type="password"
                                        placeholder={t('Account Password')}
                                        value={deletePassword}
                                        onChange={e => setDeletePassword(e.target.value)}
                                        data-dialog-autofocus
                                        required
                                    />
                                </div>
                            )}

                            {deleteError && (
                                <div className="asp-modal-error" role="alert">
                                    {deleteError}
                                </div>
                            )}

                            <div className="asp-modal-actions">
                                <button type="button" className="asp-btn-cancel" onClick={cancelDelete} disabled={isDeleting}>
                                    {t('Cancel')}
                                </button>
                                <button type="submit" className="asp-btn-danger" disabled={isDeleting}>
                                    {isDeleting ? t('Deleting...') : t('Delete Account')}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

        </div>
    )
}

export default AccountSettingsPage
