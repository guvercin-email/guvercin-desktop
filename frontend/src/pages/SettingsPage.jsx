import React, {
    useState,
    useId,
    useMemo,
    useRef,
    useEffect,
    useCallback,
    useLayoutEffect,
    createContext,
    useContext,
} from 'react'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import RulesEditor from '../components/RulesEditor.jsx'
import EmptyState from '../components/common/EmptyState.jsx'
import IdentitiesSnippetsEditor from '../components/IdentitiesSnippetsEditor.jsx'
import MailReadingControls, { useMailReadingSettings } from '../components/MailReadingControls.jsx'
import { useTheme } from '../context/ThemeContext.jsx'
import { apiFetch, downloadBlob, isNativeDownloadAvailable, saveNativeDownload } from '../utils/api'
import { exportBackup, inspectBackup, restoreBackup, snapshotBackupSettings } from '../utils/backupApi.js'
import { exportDiagnosticsBundle } from '../utils/diagnosticsApi.js'
import MailImportModal from '../components/MailImportModal.jsx'
import PgpKeyManager from '../components/PgpKeyManager.jsx'
import { LocalAiError } from '../components/LocalAiPanel.jsx'
import { getLocalAiPreferences, loadLocalAiModels, saveLocalAiPreferences, useLocalAiPreferences } from '../utils/localAiApi.js'
import { createFocusTrap } from '../utils/focusTrap.js'
import { notify } from '../utils/notify.js'
import { hydrateAccountSession, clearAccountData, clearAccountSession } from '../utils/accountStorage.js'
import {
    normalizeMailboxResponse,
    dedupeStringsCaseInsensitive,
    sortWithSavedOrder,
    compareMailboxesDefaultOrder,
} from '../utils/mailboxes'
import { importThemeFromFile } from '../theme/importThemeFile.js'
import {
    applyThemePreference,
    getStoredThemePreference,
    setStoredThemePreference,
} from '../theme/themeManager.js'
import {
    getLinkClickBehavior,
    setLinkClickBehavior,
    getAllDomainLinkBehaviors,
    setDomainLinkBehavior,
    removeDomainLinkBehavior
} from '../utils/externalLinks.js'
import {
    getComposeSettings,
    saveComposeSettings,
} from '../utils/composeSettings.js'
import {
    getNotificationSettings,
    saveNotificationSettings,
} from '../utils/notificationSettings.js'
import {
    getUIPreferences,
    saveUIPreferences,
} from '../utils/uiPreferences.js'
import {
    getGeneralSettings,
    saveGeneralSettings,
    applyMailSyncInterval,
    getLaunchAtLogin,
    getAvailableLanguages,
} from '../utils/generalSettings.js'
import {
    SHORTCUT_CATEGORIES,
    getShortcuts,
    setShortcut,
    resetShortcut,
    resetAllShortcuts,
    comboFromEvent,
    formatCombo,
    findConflict,
} from '../utils/keyboardShortcuts.js'

import {
    blockedRuleToActionKey,
    buildBlockedSenderActionPayload,
    buildTreeNodes,
    cloneOfflineBaseline,
    offlineStateEquals,
    parseSavedOrderFromSettings,
} from '../utils/settingsHelpers.js'
import './SettingsPage.css'
import { invoke } from '@tauri-apps/api/core'

const SettingsDraftContext = createContext(null)
const SettingsNestedModalContext = createContext(null)

function useNestedFocusTrap(ref, active, onEscape) {
    const nestedModalCtx = useContext(SettingsNestedModalContext)
    const onEscapeRef = useRef(onEscape)
    useEffect(() => {
        onEscapeRef.current = onEscape
    })

    useEffect(() => {
        if (!active || !ref.current) return undefined
        nestedModalCtx?.enter()
        const release = createFocusTrap(ref.current, {
            onEscape: () => onEscapeRef.current?.(),
        })
        return () => {
            release()
            nestedModalCtx?.leave()
        }
    }, [active, ref, nestedModalCtx])
}

function useSettingsDraft(id, label, { isDirty, save, revert }) {
    const ctx = useContext(SettingsDraftContext)
    const saveRef = useRef(save)
    const revertRef = useRef(revert)
    // Latest-ref pattern. Assigning during render trips react-hooks/refs and is
    // unsafe under concurrent rendering; both refs are only ever read from the
    // effect below and from the registered callbacks, so committing them here
    // is equivalent and legal.
    useEffect(() => {
        saveRef.current = save
        revertRef.current = revert
    })

    useEffect(() => {
        if (!ctx) return undefined
        if (!isDirty) {
            ctx.unregister(id)
            return undefined
        }
        ctx.register(id, {
            label,
            save: async () => {
                await saveRef.current()
            },
            revert: () => {
                revertRef.current()
            },
        })
        return () => ctx.unregister(id)
    }, [ctx, id, label, isDirty])
}

/* ─── Static category tree ─────────────────────────────────────── */
const CATEGORIES = [
    {
        id: 'accounts',
        label: 'Accounts',
        children: [
            { id: 'accounts_manage', label: 'Manage Accounts', parentId: 'accounts' },
        ],
    },
    {
        id: 'general',
        label: 'General',
        children: [
            { id: 'general_behavior', label: 'Behavior & Startup', parentId: 'general' },
            { id: 'language', label: 'Language', parentId: 'general' },
            { id: 'sync', label: 'Auto-sync', parentId: 'general' },
            { id: 'keyboard_shortcuts', label: 'Keyboard Shortcuts', parentId: 'general' },
        ],
    },
    {
        id: 'appearance',
        label: 'Appearance',
        children: [
            { id: 'theme', label: 'Theme', parentId: 'appearance' },
            { id: 'font', label: 'Font', parentId: 'appearance' },
            { id: 'layout', label: 'Layout', parentId: 'appearance' },
            { id: 'toolbar', label: 'Toolbar', parentId: 'appearance' },
            { id: 'mailbox_label_list', label: 'Mailbox & Label List', parentId: 'appearance' },
            { id: 'list_display', label: 'Message List & Preview', parentId: 'appearance' },
            { id: 'mail_reading', label: 'Message Reading', parentId: 'appearance' },
            { id: 'thread_view', label: 'Conversation View', parentId: 'appearance' },
        ],
    },
    {
        id: 'email',
        label: 'Email',
        children: [
            { id: 'compose', label: 'Compose & Send', parentId: 'email' },
            { id: 'identities_snippets', label: 'Identities & Snippets', parentId: 'email' },
            { id: 'rules', label: 'Rules', parentId: 'email' },
            { id: 'notifications', label: 'Notifications', parentId: 'email' },
            { id: 'remote_images', label: 'Remote Images', parentId: 'email' },
            { id: 'read_behavior', label: 'Mark as Read', parentId: 'email' },
            { id: 'offline', label: 'Offline', parentId: 'email' },
            { id: 'local_ai', label: 'Local AI (Ollama — Offline Only)', parentId: 'email' },
            { id: 'imap', label: 'IMAP', parentId: 'email' },
            { id: 'smtp', label: 'SMTP', parentId: 'email' },
            { id: 'links', label: 'Links', parentId: 'email' },
            { id: 'blocked', label: 'Blocked Senders', parentId: 'email' },
            { id: 'spam_filter', label: 'Spam Filter', parentId: 'email' },
        ],
    },
    {
        id: 'security',
        label: 'Security',
        children: [
            { id: 'encryption', label: 'Encryption', parentId: 'security' },
        ],
    },
    {
        id: 'advanced',
        label: 'Advanced',
        children: [
            { id: 'uninstall', label: 'Uninstall', parentId: 'advanced' },
        ],
    },
]

/** Searchable content per panel (titles, descriptions, labels, keywords). */
const PANEL_SEARCH_INDEX = {
    accounts_manage: 'account accounts manage switch add remove delete erase log out logout sign out session gmail imap google oauth hesap',
    general_behavior: 'behavior startup launch login tray close quit minimize window behavior app start',
    language: 'language lang locale translation translate dil türkçe english deutsch french español',
    sync: 'sync synchronize interval auto automatic refresh mail periodic background',
    keyboard_shortcuts: 'keyboard shortcut shortcuts hotkey hotkeys custom keybinding keybindings key binding chord input cmd ctrl alt shift send enter kısayol',
    theme: 'theme themes light dark system import imported theme file json custom appearance colors colours mode manual choose tema',
    font: 'font typeface typography family inter sans serif system appearance text readability',
    layout: 'layout drag drop sidebar toolbar tabs top bottom left right',
    toolbar: 'toolbar ribbon submenu icon text button style compact large vertical appearance',
    mailbox_label_list: 'sidebar mail counts unread total both none mailbox label list order reorder arrows folders',
    list_display: 'message list density compact normal preview panel position right bottom conversation layout display',
    mail_reading: 'message reading zoom plain-text size font mesaj okuma yakınlaştırma yazı boyutu',
    thread_view: 'conversation thread view grouped messages discussion mail conversation grouped',
    compose: 'compose send signature signatures html font size plain rich text format undo send delay autosave draft interval reply quote top bottom position cc myself self writing attachment attachments',
    identities_snippets: 'sender identity identities alias aliases from address snippets templates canned responses signature signatures reply-to default address imza',
    rules: 'rule rules filter filters inbox condition conditions action actions preview dry run dry-run apply existing activity log automation automatic labels move kural',
    notifications: 'notifications notify native desktop alert sound mute silent preview show hide privacy do not disturb dnd quiet hours vip senders badge count unread total dock tray',
    remote_images: 'remote images load block auto prompt privacy safety external tracking',
    read_behavior: 'mark read delay auto open email messages read unread',
    offline: 'offline sync download folders labels cache attachments policy days count enable email caching',
    local_ai: 'local ai ollama openai compatible offline localhost loopback model provider endpoint summarize action items draft reply yerel yapay zekâ çevrimdışı model sağlayıcı uç nokta özet yanıt taslağı',
    imap: 'imap incoming mail server port password ssl starttls encryption connection',
    smtp: 'smtp outgoing mail server port password ssl starttls',
    links: 'links link click open browser copy clipboard external url mailto tel',
    blocked: 'blocked senders block delete spam archive email addresses automatically moved',
    spam_filter: 'spam filter junk automatically move suspected spam otomatik şüpheli posta spam filtresi',
    encryption: 'security encryption encrypt encrypted stored data at rest sqlite decrypt plaintext AES-256 SQLCipher XChaCha20 encrypted backup encrypted profile backup export import inspect restore guvercin-backup passphrase password import mail mbox eml thunderbird apple mail migrate messages e-posta içe aktar local diagnostics diagnostic bundle logs troubleshooting report redacted support güvenlik şifreleme yedek openpgp pgp gpg gnupg public key keys fingerprint import asc pub encrypt sign verify signature anahtar parmak izi imza doğrula',
    uninstall: 'uninstall remove delete app application data local data wipe erase clean reset kaldır sil',
}

function SearchResultsPage({ filteredCategories, searchQuery, onSelectPanel, onSelectCategory, onClearSearch, accountId, onClose, onRefreshAccount, appearance }) {
    const { t } = useTranslation()
    const q = searchQuery.trim().toLowerCase()
    if (!q || filteredCategories.length === 0) {
        return (
            <div className="sp-section">
                <h2 className="sp-search-results__main-title">{t('Search Results')}</h2>
                <EmptyState
                    icon={(
                        <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                            <circle cx="11" cy="11" r="8" /><line x1="21" y1="21" x2="16.65" y2="16.65" />
                        </svg>
                    )}
                    title={t('No results found.')}
                    description={q ? t('No settings match “{{query}}”. Try another word, such as backup, rules, signature or theme.', { query: searchQuery.trim() }) : ''}
                    actionLabel={q && onClearSearch ? t('Clear search') : ''}
                    onAction={q ? onClearSearch : null}
                />
            </div>
        )
    }
    return (
        <div className="sp-section sp-search-results">
            <h2 className="sp-search-results__main-title">{t('Search Results')}</h2>
            {filteredCategories.map((cat) => (
                <div key={cat.id} className="sp-search-results__category">
                    <button
                        type="button"
                        className="sp-search-results__category-title"
                        onClick={() => onSelectCategory(cat.id)}
                    >
                        <HighlightMatch text={t(cat.label)} query={q} />
                    </button>
                    {cat.children.map((child) => (
                        <div key={child.id} className="sp-search-results__item">
                            <button
                                type="button"
                                className="sp-search-results__item-title"
                                onClick={() => onSelectPanel(child.id)}
                            >
                                <HighlightMatch text={t(child.label)} query={q} />
                            </button>
                            <div className="sp-search-results__item-body">
                                {renderSinglePanel(child.id, accountId, onClose, onRefreshAccount, searchQuery, appearance)}
                            </div>
                        </div>
                    ))}
                </div>
            ))}
        </div>
    )
}

// Every word of the query has to appear somewhere in the text, so
// "encrypted backup" or "backup restore" find the panel even though the
// words are not adjacent in its index.
function textMatchesSearch(text, query) {
    const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean)
    if (words.length === 0) return false
    const haystack = String(text || '').toLowerCase()
    return words.every((word) => haystack.includes(word))
}

function panelMatchesSearch(panelId, query, label = '') {
    if (!query) return false
    const index = PANEL_SEARCH_INDEX[panelId]
    if (!index && !label) return false
    return textMatchesSearch(`${label} ${index || ''}`, query)
}

function escapeRegex(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function HighlightMatch({ text, query }) {
    if (!query || !text) return text
    const escaped = escapeRegex(query)
    const parts = String(text).split(new RegExp(`(${escaped})`, 'gi'))
    return parts.map((part, i) =>
        part.toLowerCase() === query.toLowerCase() ? (
            <mark key={i} className="sp-search-highlight">{part}</mark>
        ) : (
            part
        )
    )
}

/* ─── Theme settings panel ──────────────────────────────────────── */
const BUILTIN_THEMES = [
    { name: 'light', label: 'Light', swatches: ['#FFF5CA', '#FFCB08', '#343a40'] },
    { name: 'dark', label: 'Dark', swatches: ['#0f1115', '#3b3f46', '#e9eaec'] },
]

const FONT_FALLBACK_OPTIONS = [
    'Inter', 'Arial', 'Verdana', 'Tahoma', 'Trebuchet MS', 'Times New Roman',
    'Georgia', 'Garamond', 'Courier New', 'Segoe UI', 'system-ui',
]

function applyAppFontFamily(name) {
    const safe = (name || 'Inter').trim() || 'Inter'
    document.body.style.fontFamily = `"${safe}", sans-serif`
}

function FontSettings({
    accountId,
    searchQuery = '',
    fontDraft,
    setFontDraft,
    fontBaselineRef,
    fontReady,
}) {
    const { t } = useTranslation()
    const [fonts, setFonts] = useState(FONT_FALLBACK_OPTIONS)
    const [saving, setSaving] = useState(false)
    const [persistError, setPersistError] = useState(null)

    useEffect(() => {
        let active = true
        if ('queryLocalFonts' in window) {
            window.queryLocalFonts()
                .then((localFonts) => {
                    if (!active) return
                    const uniqueFamilies = new Set()
                    localFonts.forEach((f) => uniqueFamilies.add(f.family))
                    if (uniqueFamilies.size > 0) {
                        setFonts(Array.from(uniqueFamilies).sort())
                    }
                })
                .catch((err) => console.warn('[SettingsPage] Settings action failed:', err))
        }
        return () => {
            active = false
        }
    }, [])

    useEffect(() => {
        setFonts((prev) => (prev.includes(fontDraft) ? prev : [...prev, fontDraft].sort()))
    }, [fontDraft])

    const persistFont = useCallback(async () => {
        if (!accountId) {
            localStorage.setItem('font', fontDraft)
            fontBaselineRef.current = fontDraft
            return
        }
        setPersistError(null)
        const res = await apiFetch(`/api/account/${accountId}/font`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ font: fontDraft }),
        })
        if (!res.ok) throw new Error('save_failed')
        localStorage.setItem('font', fontDraft)
        fontBaselineRef.current = fontDraft
    }, [accountId, fontDraft, fontBaselineRef])

    const saveFontDraft = useCallback(async () => {
        setSaving(true)
        setPersistError(null)
        try {
            await persistFont()
        } catch (e) {
            console.error(e)
            setPersistError(t('Could not save font. Try again.'))
            throw new Error('save_failed', { cause: e })
        } finally {
            setSaving(false)
        }
    }, [t, persistFont])

    const fontDirty = fontDraft !== fontBaselineRef.current

    useSettingsDraft('font-appearance', 'Font', {
        isDirty: fontDirty,
        save: saveFontDraft,
        revert: () => {
            const base = fontBaselineRef.current
            setFontDraft(base)
            applyAppFontFamily(base)
            setPersistError(null)
        },
    })

    const handleFontChange = (e) => {
        const name = e.target.value
        setFontDraft(name)
        applyAppFontFamily(name)
    }

    if (!fontReady) {
        return (
            <div className="sp-section">
                <h2 className="sp-section__title"><HighlightMatch text={t('Font')} query={searchQuery} /></h2>
                <div className="sp-loading-row">
                    <div className="sp-spinner" />
                    <span>{t('Loading…')}</span>
                </div>
            </div>
        )
    }

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Font')} query={searchQuery} /></h2>
            <p className="sp-section__desc">
                <HighlightMatch text={t('Choose the typeface used across the application. Changes apply as a preview until you save.')} query={searchQuery} />
            </p>

            <div className="sp-form-field sp-font-field">
                <label htmlFor="sp-font-select"><HighlightMatch text={t('Font family')} query={searchQuery} /></label>
                <select
                    id="sp-font-select"
                    className="sp-font-select"
                    value={fontDraft}
                    onChange={handleFontChange}
                >
                    {fonts.map((font) => (
                        <option key={font} value={font} style={{ fontFamily: `"${font}", sans-serif` }}>
                            {font}
                        </option>
                    ))}
                </select>
                <p className="sp-section__hint">
                    <HighlightMatch
                        text={t('If your browser supports it, local fonts are listed. Allow font access when prompted to see all installed families.')}
                        query={searchQuery}
                    />
                </p>
            </div>

            <div
                className="sp-font-preview"
                style={{ fontFamily: `"${fontDraft}", sans-serif` }}
            >
                <HighlightMatch text={t('The quick brown fox jumps over the lazy dog.')} query={searchQuery} />
            </div>

            {persistError && (
                <div className="sp-form-message sp-form-message--error" style={{ marginTop: 12 }}>
                    {persistError}
                </div>
            )}

            <button
                type="button"
                className="sp-save-btn"
                style={{ marginTop: 20 }}
                onClick={() => saveFontDraft().catch((err) => console.warn('[SettingsPage] Settings action failed:', err))}
                disabled={saving || !fontDirty}
            >
                {saving ? t('Saving…') : t('Save')}
            </button>
        </div>
    )
}

function LayoutSettings({
    accountId,
    searchQuery = '',
    layoutDraft,
    setLayoutDraft,
    layoutBaselineRef,
    layoutReady,
}) {
    const { t } = useTranslation()
    const [saving, setSaving] = useState(false)
    const [persistError, setPersistError] = useState(null)
    const [draggedItem, setDraggedItem] = useState(null)
    const [dragOverZone, setDragOverZone] = useState(null)
    const [dragOverInvalid, setDragOverInvalid] = useState(false)

    const persistLayout = useCallback(async () => {
        const layoutJson = JSON.stringify(layoutDraft)
        if (!accountId) {
            localStorage.setItem('layout', layoutJson)
            layoutBaselineRef.current = JSON.parse(layoutJson)
            window.dispatchEvent(new Event('guvercin-layout-changed'))
            return
        }
        setPersistError(null)
        const res = await apiFetch(`/api/account/${accountId}/layout`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ layout: layoutJson }),
        })
        if (!res.ok) throw new Error('save_failed')
        localStorage.setItem('layout', layoutJson)
        layoutBaselineRef.current = JSON.parse(layoutJson)
        window.dispatchEvent(new Event('guvercin-layout-changed'))
    }, [accountId, layoutDraft, layoutBaselineRef])

    const saveLayoutDraft = useCallback(async () => {
        setSaving(true)
        setPersistError(null)
        try {
            await persistLayout()
        } catch (e) {
            console.error(e)
            setPersistError(t('Could not save layout. Try again.'))
            throw new Error('save_failed', { cause: e })
        } finally {
            setSaving(false)
        }
    }, [t, persistLayout])

    const layoutDirty = JSON.stringify(layoutDraft) !== JSON.stringify(layoutBaselineRef.current)

    useSettingsDraft('layout-appearance', 'Layout', {
        isDirty: layoutDirty,
        save: saveLayoutDraft,
        revert: () => {
            const base = layoutBaselineRef.current
            setLayoutDraft(JSON.parse(JSON.stringify(base)))
            setPersistError(null)
        },
    })

    const BAR_LABELS = {
        main: 'Main Bar',
        tabs: 'Tabs Bar',
        tools: 'Toolbar',
        apps: 'Apps Bar',
        mailboxes: 'Mailboxes Bar',
        maillist: 'Mail List Bar'
    }

    const BAR_BADGES = {
        main: 'MAIN',
        tabs: 'TABS',
        tools: 'TOOLS',
        apps: 'APPS',
        mailboxes: 'MBX',
        maillist: 'ML'
    }

    const BAR_ZONES = {
        main: ['top', 'bottom', 'left', 'right'],
        tabs: ['top', 'bottom', 'left', 'right'],
        tools: ['top', 'bottom'],
        apps: ['top', 'bottom', 'left', 'right'],
        mailboxes: ['left', 'right'],
        maillist: ['left', 'right']
    }
    const ZONE_LABELS = {
        top: 'Top',
        bottom: 'Bottom',
        left: 'Left',
        right: 'Right'
    }

    const handleDragStart = (e, item) => {
        e.dataTransfer.setData('text/plain', item)
        setDraggedItem(item)
        setDragOverZone(null)
        setDragOverInvalid(false)
    }

    const handleDrop = (e, zoneId) => {
        e.preventDefault()
        const item = e.dataTransfer.getData('text/plain')
        if (!item) return

        if (!BAR_ZONES[item]?.includes(zoneId)) {
            setDraggedItem(null)
            setDragOverZone(null)
            setDragOverInvalid(false)
            return
        }
        
        const newLayout = { top: [...layoutDraft.top], bottom: [...layoutDraft.bottom], left: [...layoutDraft.left], right: [...layoutDraft.right] }
        Object.keys(newLayout).forEach(k => {
            newLayout[k] = newLayout[k].filter(i => i !== item)
        })
        
        const targetItem = e.target.closest('.ls-item')?.dataset.item;
        if (targetItem && targetItem !== item) {
           const idx = newLayout[zoneId].indexOf(targetItem);
           if (idx >= 0) newLayout[zoneId].splice(idx, 0, item);
           else newLayout[zoneId].push(item);
        } else {
           newLayout[zoneId].push(item)
        }
        
        Object.keys(newLayout).forEach(k => {
            const mainIdx = newLayout[k].indexOf('main')
            if (mainIdx > 0) {
                newLayout[k].splice(mainIdx, 1)
                newLayout[k].unshift('main')
            }
            const appsIdx = newLayout[k].indexOf('apps')
            if (appsIdx > 0) {
                newLayout[k].splice(appsIdx, 1)
                const insertAt = newLayout[k][0] === 'main' ? 1 : 0
                newLayout[k].splice(insertAt, 0, 'apps')
            }
        })
        
        setLayoutDraft(newLayout)
        setDraggedItem(null)
        setDragOverZone(null)
        setDragOverInvalid(false)
    }

    const handleDragOver = (e, zoneId) => {
        e.preventDefault()
        const item = draggedItem
        if (!item) return
        const isAllowed = BAR_ZONES[item]?.includes(zoneId)
        setDragOverZone(zoneId)
        setDragOverInvalid(!isAllowed)
        e.dataTransfer.dropEffect = isAllowed ? 'move' : 'none'
    }

    const handleDragLeave = (zoneId) => {
        if (dragOverZone === zoneId) {
            setDragOverZone(null)
            setDragOverInvalid(false)
        }
    }

    if (!layoutReady || !layoutDraft) {
        return (
            <div className="sp-section">
                <h2 className="sp-section__title"><HighlightMatch text={t('Layout')} query={searchQuery} /></h2>
                <div className="sp-loading-row">
                    <div className="sp-spinner" />
                    <span>{t('Loading…')}</span>
                </div>
            </div>
        )
    }

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Layout')} query={searchQuery} /></h2>
            <p className="sp-section__desc">
                <HighlightMatch text={t('Drag and drop bars to configure your layout. Changes apply visually; save to keep them.')} query={searchQuery} />
            </p>

            <div className="ls-container">
                <div className="ls-preview-board">
                    <div className="ls-screen">
                        {['top', 'left', 'center', 'right', 'bottom'].map(zone => (
                            zone === 'center' ? (
                                <div key={zone} className="ls-center">
                                    <div className="ls-center-label">{t('Reading Pane')}</div>
                                </div>
                            ) : (
                                <div 
                                    key={zone}
                                    className={`ls-zone ls-zone--${zone}${dragOverZone === zone ? ' is-dragover' : ''}${dragOverZone === zone && dragOverInvalid ? ' is-invalid' : ''}`}
                                    onDrop={(e) => handleDrop(e, zone)}
                                    onDragOver={(e) => handleDragOver(e, zone)}
                                    onDragLeave={() => handleDragLeave(zone)}
                                >
                                    <div className="ls-zone-label">{t(ZONE_LABELS[zone])}</div>
                                    <div className="ls-zone-items">
                                        {layoutDraft[zone].map(item => (
                                            <div
                                                key={item}
                                                className="ls-item"
                                                draggable
                                                onDragStart={(e) => handleDragStart(e, item)}
                                                onDragEnd={() => {
                                                    setDraggedItem(null)
                                                    setDragOverZone(null)
                                                    setDragOverInvalid(false)
                                                }}
                                                data-item={item}
                                            >
                                                <span className="ls-item__badge">{BAR_BADGES[item]}</span>
                                                <span className="ls-item__label">{t(BAR_LABELS[item])}</span>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            )
                        ))}
                    </div>
                </div>
                <div className="ls-info">
                    {t('The main bar sits outermost, followed by the apps bar and then the other bars. When the apps bar is on the left or right, the top and bottom bars start inside it. Place the tools bar at the top or bottom and the mailbox and mail lists on the left or right.')}
                </div>
            </div>

            {persistError && (
                <div className="sp-form-message sp-form-message--error" style={{ marginTop: 12 }}>
                    {persistError}
                </div>
            )}

            <button
                type="button"
                className="sp-save-btn"
                style={{ marginTop: 20 }}
                onClick={() => saveLayoutDraft().catch((err) => console.warn('[SettingsPage] Settings action failed:', err))}
                disabled={saving || !layoutDirty}
            >
                {saving ? t('Saving…') : t('Save')}
            </button>
        </div>
    )
}

const TOOLBAR_STYLE_OPTIONS = [
    { value: 'icon_small', label: 'Icon only (Small)', icon: true, text: false },
    { value: 'icon_large', label: 'Icon only (Large)', icon: true, text: false },
    { value: 'text_small', label: 'Text only (Small)', icon: false, text: true },
    { value: 'icon_text_small', label: 'Icon + Text (Small)', icon: true, text: true },
    { value: 'icon_text_large_vertical', label: 'Icon + Text (Large Vertical)', icon: true, text: true },
]

function normalizeToolbarStyle(value) {
    const normalized = (value || '').toString().trim().toLowerCase()
    if (TOOLBAR_STYLE_OPTIONS.some((option) => option.value === normalized)) {
        return normalized
    }
    return 'icon_text_small'
}

function ToolbarPreviewButton({ styleValue, icon, label }) {
    const showIcon = styleValue !== 'text_small'
    const showLabel = styleValue !== 'icon_small' && styleValue !== 'icon_large'
    return (
        <button type="button" className={`sp-toolbar-preview__btn sp-toolbar-preview__btn--${styleValue}`} tabIndex={-1}>
            {showIcon && <span className="sp-toolbar-preview__icon">{icon}</span>}
            {showLabel && <span className="sp-toolbar-preview__label">{label}</span>}
        </button>
    )
}

function ToolbarSettings({
    searchQuery = '',
    toolbarStyleDraft,
    setToolbarStyleDraft,
    toolbarStyleBaselineRef,
    toolbarStyleReady,
}) {
    const { t } = useTranslation()
    const [saving, setSaving] = useState(false)
    const [persistError, setPersistError] = useState(null)
    const normalizedDraft = normalizeToolbarStyle(toolbarStyleDraft)
    const toolbarStyleDirty = normalizedDraft !== normalizeToolbarStyle(toolbarStyleBaselineRef.current)

    const persistToolbarStyle = useCallback(async () => {
        const safeStyle = normalizeToolbarStyle(toolbarStyleDraft)
        localStorage.setItem('toolbar_style', safeStyle)
        toolbarStyleBaselineRef.current = safeStyle
        window.dispatchEvent(new Event('guvercin-toolbar-style-changed'))
        setPersistError(null)
    }, [toolbarStyleBaselineRef, toolbarStyleDraft])

    const saveToolbarDraft = useCallback(async () => {
        setSaving(true)
        setPersistError(null)
        try {
            await persistToolbarStyle()
        } catch (e) {
            console.error(e)
            setPersistError(t('Could not save toolbar style. Try again.'))
            throw new Error('save_failed', { cause: e })
        } finally {
            setSaving(false)
        }
    }, [t, persistToolbarStyle])

    useSettingsDraft('toolbar-appearance', 'Toolbar', {
        isDirty: toolbarStyleDirty,
        save: saveToolbarDraft,
        revert: () => {
            const base = normalizeToolbarStyle(toolbarStyleBaselineRef.current)
            setToolbarStyleDraft(base)
            setPersistError(null)
        },
    })

    if (!toolbarStyleReady) {
        return (
            <div className="sp-section">
                <h2 className="sp-section__title"><HighlightMatch text={t('Toolbar')} query={searchQuery} /></h2>
                <div className="sp-loading-row">
                    <div className="sp-spinner" />
                    <span>{t('Loading…')}</span>
                </div>
            </div>
        )
    }

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Toolbar')} query={searchQuery} /></h2>
            <p className="sp-section__desc">
                <HighlightMatch text={t('Choose how ribbon toolbar buttons look in Dashboard.')} query={searchQuery} />
            </p>

            <div className="sp-toolbar-style-grid">
                {TOOLBAR_STYLE_OPTIONS.map((option) => (
                    <label key={option.value} className={`sp-toolbar-style-card ${normalizedDraft === option.value ? 'active' : ''}`}>
                        <input
                            type="radio"
                            name="toolbar-style"
                            value={option.value}
                            checked={normalizedDraft === option.value}
                            onChange={(e) => setToolbarStyleDraft(e.target.value)}
                        />
                        <div className="sp-toolbar-style-card__label">{t(option.label)}</div>
                        <div className="sp-toolbar-preview">
                            <ToolbarPreviewButton styleValue={option.value} icon={<img src="/img/icons/mail.svg" className="svg-icon-inline" />} label={t('New')} />
                            <ToolbarPreviewButton styleValue={option.value} icon={<img src="/img/icons/move-to-folder.svg" className="svg-icon-inline" />} label={t('Move')} />
                            <ToolbarPreviewButton styleValue={option.value} icon={<img src="/img/icons/label.svg" className="svg-icon-inline" />} label={t('Label')} />
                        </div>
                    </label>
                ))}
            </div>

            {persistError && (
                <div className="sp-form-message sp-form-message--error" style={{ marginTop: 12 }}>
                    {persistError}
                </div>
            )}

            <button
                type="button"
                className="sp-save-btn"
                style={{ marginTop: 20 }}
                onClick={() => saveToolbarDraft().catch((err) => console.warn('[SettingsPage] Settings action failed:', err))}
                disabled={saving || !toolbarStyleDirty}
            >
                {saving ? t('Saving…') : t('Save')}
            </button>
        </div>
    )
}

function ThemeSettings({
    accountId,
    searchQuery = '',
    themeDraft,
    setThemeDraft,
    themeBaselineRef,
}) {
    const { t } = useTranslation()
    const { availableThemes, refreshThemes } = useTheme()
    const themeImportInputRef = useRef(null)
    const [importThemeBusy, setImportThemeBusy] = useState(false)
    const [importThemeMessage, setImportThemeMessage] = useState(null)
    const [saving, setSaving] = useState(false)

    const persistThemeToBackend = useCallback(async (themeValue) => {
        if (!accountId) return
        const res = await apiFetch(`/api/account/${accountId}/theme`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ theme: themeValue }),
        })
        if (!res.ok) throw new Error('save_failed')
    }, [accountId])

    const applyPreview = async (next) => {
        setThemeDraft(next)
        await applyThemePreference(next)
    }

    const chooseManual = async (name) => {
        await applyPreview({ mode: 'manual', name })
    }

    const chooseSystem = async () => {
        await applyPreview({ mode: 'system', name: themeDraft.name })
    }

    const handleImportThemeClick = () => {
        setImportThemeMessage(null)
        themeImportInputRef.current?.click()
    }

    const handleImportThemeFile = async (e) => {
        const file = e.target.files?.[0]
        e.target.value = ''
        if (!file) return
        setImportThemeBusy(true)
        setImportThemeMessage(null)
        try {
            const result = await importThemeFromFile(file, { skipTempKeys: true })
            if (!result.ok) {
                setImportThemeMessage({ type: 'error', text: 'Theme file is invalid.' })
                return
            }
            await refreshThemes()
            await applyPreview({ mode: 'manual', name: result.themeName })
            setImportThemeMessage({ type: 'success', text: 'Theme imported — click Save to keep it.' })
        } catch (err) {
            console.error(err)
            setImportThemeMessage({ type: 'error', text: 'Theme file is invalid.' })
        } finally {
            setImportThemeBusy(false)
        }
    }

    const persistTheme = useCallback(async () => {
        const p = themeDraft
        const backendVal = p.mode === 'manual' ? p.name : 'SYSTEM'
        if (accountId) {
            await persistThemeToBackend(backendVal)
        }
        setStoredThemePreference(p.mode, p.name)
        themeBaselineRef.current = { mode: p.mode, name: p.name }
        window.dispatchEvent(new Event('guvercin-theme-changed'))
    }, [accountId, persistThemeToBackend, themeDraft, themeBaselineRef])

    const saveThemeDraft = useCallback(async () => {
        setSaving(true)
        try {
            await persistTheme()
        } catch (e) {
            console.error(e)
            throw new Error('save_failed', { cause: e })
        } finally {
            setSaving(false)
        }
    }, [persistTheme])

    const b = themeBaselineRef.current
    const themeDirty = b != null && (
        themeDraft.mode !== b.mode || themeDraft.name !== b.name
    )

    useSettingsDraft('theme-appearance', 'Theme', {
        isDirty: themeDirty,
        save: saveThemeDraft,
        revert: () => {
            const base = themeBaselineRef.current
            if (!base) return
            setThemeDraft({ mode: base.mode, name: base.name })
            void applyThemePreference({ mode: base.mode, name: base.name })
        },
    })

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Theme')} query={searchQuery} /></h2>
            <p className="sp-section__desc">
                <HighlightMatch text={t('Choose the appearance for the application. Preview updates immediately; save to keep your choice.')} query={searchQuery} />
            </p>

            <div className="sp-theme-grid">
                {BUILTIN_THEMES.map((theme) => (
                    <button
                        key={theme.name}
                        type="button"
                        className={`sp-theme-card ${themeDraft.mode === 'manual' && themeDraft.name === theme.name ? 'active' : ''}`}
                        onClick={() => chooseManual(theme.name)}
                    >
                        <div className="sp-theme-card__swatches">
                            {theme.swatches.map((color) => (
                                <span
                                    key={color}
                                    className="sp-theme-swatch"
                                    style={{ background: color }}
                                    aria-hidden="true"
                                />
                            ))}
                        </div>
                        <div className="sp-theme-card__label"><HighlightMatch text={t(theme.label)} query={searchQuery} /></div>
                        {themeDraft.mode === 'manual' && themeDraft.name === theme.name && (
                            <span className="sp-theme-card__check">✓</span>
                        )}
                    </button>
                ))}
            </div>

            {availableThemes.filter((n) => n !== 'light' && n !== 'dark').length > 0 && (
                <div className="sp-theme-extra-list">
                    <h4 className="sp-theme-extra-title">{t('Other Themes')}</h4>
                    <div className="sp-theme-grid">
                        {availableThemes.filter((n) => n !== 'light' && n !== 'dark').map((name) => (
                            <button
                                key={name}
                                type="button"
                                className={`sp-theme-card ${themeDraft.mode === 'manual' && themeDraft.name === name ? 'active' : ''}`}
                                onClick={() => chooseManual(name)}
                            >
                                <div className="sp-theme-card__swatches">
                                    <span className="sp-theme-swatch" style={{ background: 'var(--bg-primary)' }} />
                                    <span className="sp-theme-swatch" style={{ background: 'var(--brand-accent)' }} />
                                </div>
                                <div className="sp-theme-card__label"><HighlightMatch text={name} query={searchQuery} /></div>
                                {themeDraft.mode === 'manual' && themeDraft.name === name && (
                                    <span className="sp-theme-card__check">✓</span>
                                )}
                            </button>
                        ))}
                    </div>
                </div>
            )}

            <div className="sp-theme-actions">
                <button
                    type="button"
                    className={`sp-system-btn ${themeDraft.mode !== 'manual' ? 'active' : ''}`}
                    onClick={chooseSystem}
                >
                    <span className="sp-system-btn__icon">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <circle cx="12" cy="12" r="4" /><line x1="12" y1="2" x2="12" y2="6" /><line x1="12" y1="18" x2="12" y2="22" />
                            <line x1="4.22" y1="4.22" x2="7.05" y2="7.05" /><line x1="16.95" y1="16.95" x2="19.78" y2="19.78" />
                            <line x1="2" y1="12" x2="6" y2="12" /><line x1="18" y1="12" x2="22" y2="12" />
                            <line x1="4.22" y1="19.78" x2="7.05" y2="16.95" /><line x1="16.95" y1="7.05" x2="19.78" y2="4.22" />
                        </svg>
                    </span>
                    <HighlightMatch text={t('System')} query={searchQuery} />
                    {themeDraft.mode !== 'manual' && <span className="sp-system-btn__badge">{t('Active')}</span>}
                </button>

                <input
                    ref={themeImportInputRef}
                    type="file"
                    accept="application/json,.json"
                    className="sp-hidden-file-input"
                    aria-hidden
                    tabIndex={-1}
                    onChange={handleImportThemeFile}
                />
                <button
                    type="button"
                    className="sp-ghost-btn"
                    onClick={handleImportThemeClick}
                    disabled={importThemeBusy}
                >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline points="17 8 12 3 7 8" /><line x1="12" y1="3" x2="12" y2="15" />
                    </svg>
                    <HighlightMatch text={t('Import Theme')} query={searchQuery} />
                </button>
            </div>
            {importThemeMessage && (
                <div className={`sp-form-message sp-form-message--${importThemeMessage.type}`} style={{ marginTop: 14 }}>
                    {importThemeMessage.text}
                </div>
            )}

            <button
                type="button"
                className="sp-save-btn"
                style={{ marginTop: 34 }}
                onClick={() => saveThemeDraft().catch((err) => console.warn('[SettingsPage] Settings action failed:', err))}
                disabled={saving || !themeDirty}
            >
                {saving ? t('Saving…') : t('Save')}
            </button>
        </div>
    )
}

/* ─── Server settings (shared by IMAP and SMTP) ─────────────────── */
// Mirrors the backend's SMTP resolver: the SMTP mode is its own setting, and
// the IMAP mode is only a fallback for accounts saved before they were split.
function resolveSmtpSslMode(data) {
    const explicit = String(data?.smtpSslMode || '').trim()
    if (explicit) return explicit.toUpperCase()
    const legacy = String(data?.sslMode || '').trim()
    if (legacy) return legacy.toUpperCase()
    return Number(data?.smtpPort) === 465 ? 'SSL' : 'STARTTLS'
}

function ServerSettings({ accountId, type, searchQuery = '' }) {
    const { t } = useTranslation()
    const isImap = type === 'imap'
    const draftId = isImap ? 'imap-server' : 'smtp-server'
    const draftLabel = isImap ? 'IMAP server' : 'SMTP server'
    const [form, setForm] = useState({
        server: '',
        port: '',
        password: '',
        sslMode: 'STARTTLS',
    })
    const [loading, setLoading] = useState(true)
    const [saving, setSaving] = useState(false)
    const [message, setMessage] = useState(null)
    const baselineRef = useRef(null)
    const formRef = useRef(form)
    useLayoutEffect(() => {
        formRef.current = form
    }, [form])

    // Load current settings
    useEffect(() => {
        if (!accountId) {
            setLoading(false)
            return
        }
        let active = true
        apiFetch(`/api/account/${accountId}/settings`, { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : Promise.reject(r)))
            .then((data) => {
                if (!active) return
                const next = {
                    server: isImap ? (data.imapServer || '') : (data.smtpServer || ''),
                    port: isImap ? (data.imapPort != null ? String(data.imapPort) : '') : (data.smtpPort != null ? String(data.smtpPort) : ''),
                    password: '',
                    sslMode: isImap
                        ? (data.sslMode || 'STARTTLS')
                        : resolveSmtpSslMode(data),
                }
                baselineRef.current = { server: next.server, port: next.port, sslMode: next.sslMode }
                setForm(next)
                setLoading(false)
            })
            .catch(() => {
                if (active) setLoading(false)
            })
        return () => {
            active = false
        }
    }, [accountId, isImap])

    const handleChange = (e) => {
        const { name, value } = e.target
        setForm((prev) => ({ ...prev, [name]: value }))
    }

    const persistServerSettings = useCallback(async () => {
        if (!accountId) return
        const f = formRef.current
        setSaving(true)
        setMessage(null)
        try {
            const body = isImap
                ? {
                    imapServer: f.server,
                    imapPort: f.port,
                    sslMode: f.sslMode,
                    ...(f.password ? { password: f.password } : {}),
                }
                : {
                    smtpServer: f.server,
                    smtpPort: f.port,
                    smtpSslMode: f.sslMode,
                    ...(f.password ? { password: f.password } : {}),
                }

            const res = await apiFetch(`/api/account/${accountId}/settings`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            })
            if (!res.ok) throw new Error('Save failed')
            baselineRef.current = { server: f.server, port: f.port, sslMode: f.sslMode }
            setMessage({ type: 'success', text: t('Settings saved successfully.') })
            setForm((prev) => ({ ...prev, password: '' }))
        } catch {
            setMessage({ type: 'error', text: t('Failed to save settings.') })
            throw new Error('save_failed')
        } finally {
            setSaving(false)
        }
    }, [t, accountId, isImap])

    const handleSave = (e) => {
        e.preventDefault()
        void persistServerSettings().catch((err) => console.warn('[SettingsPage] Settings action failed:', err))
    }

    const b = baselineRef.current
    const serverDirty = !loading && b != null && (
        form.server !== b.server
        || form.port !== b.port
        || form.sslMode !== b.sslMode
        || form.password.length > 0
    )
    useSettingsDraft(draftId, draftLabel, {
        isDirty: serverDirty,
        save: persistServerSettings,
        revert: () => {
            const base = baselineRef.current
            if (!base) return
            setForm({ server: base.server, port: base.port, password: '', sslMode: base.sslMode })
        },
    })

    if (loading) {
        return (
            <div className="sp-section">
                <h2 className="sp-section__title"><HighlightMatch text={isImap ? 'IMAP' : 'SMTP'} query={searchQuery} /></h2>
                <div className="sp-loading-row">
                    <div className="sp-spinner" />
                    <span>{t('Loading settings…')}</span>
                </div>
            </div>
        )
    }

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={isImap ? 'IMAP' : 'SMTP'} query={searchQuery} /></h2>
            <p className="sp-section__desc">
                <HighlightMatch text={isImap ? t('Incoming mail server settings.') : t('Outgoing mail server settings.')} query={searchQuery} />
            </p>

            <form className="sp-server-form" onSubmit={handleSave}>
                <div className="sp-form-row sp-form-row--2col">
                    <div className="sp-form-field">
                        <label htmlFor={`${type}-server`}>
                            <HighlightMatch text={isImap ? t('IMAP Server') : t('SMTP Server')} query={searchQuery} />
                        </label>
                        <input
                            id={`${type}-server`}
                            type="text"
                            name="server"
                            placeholder="127.0.0.1"
                            value={form.server}
                            onChange={handleChange}
                            required
                        />
                    </div>
                    <div className="sp-form-field">
                        <label htmlFor={`${type}-port`}>
                            <HighlightMatch text={isImap ? t('IMAP Port') : t('SMTP Port')} query={searchQuery} />
                        </label>
                        <input
                            id={`${type}-port`}
                            type="number"
                            name="port"
                            placeholder={isImap ? '1143' : '1025'}
                            step="1"
                            value={form.port}
                            onChange={handleChange}
                            required
                        />
                    </div>
                </div>

                <div className="sp-form-field">
                    <label htmlFor={`${type}-password`}><HighlightMatch text={t('Password')} query={searchQuery} /></label>
                    <input
                        id={`${type}-password`}
                        type="password"
                        name="password"
                        placeholder={t('Leave blank to keep current password')}
                        value={form.password}
                        onChange={handleChange}
                    />
                </div>

                <div className="sp-form-field">
                    <label><HighlightMatch text={t('Connection Encryption Mode')} query={searchQuery} /></label>
                    <div className="sp-radio-group">
                        {['STARTTLS', 'SSL', 'NONE'].map((mode) => (
                            <label key={mode} className="sp-radio-label">
                                <input
                                    type="radio"
                                    name="sslMode"
                                    value={mode}
                                    checked={form.sslMode === mode}
                                    onChange={handleChange}
                                />
                                <HighlightMatch text={mode === 'SSL' ? 'SSL/TLS' : mode} query={searchQuery} />
                            </label>
                        ))}
                    </div>
                </div>

                {message && (
                    <div className={`sp-form-message sp-form-message--${message.type}`}>
                        {message.text}
                    </div>
                )}

                <button
                    type="submit"
                    className="sp-save-btn"
                    disabled={saving || !serverDirty}
                >
                    {saving ? t('Saving…') : t('Save Settings')}
                </button>
            </form>
        </div>
    )
}

/* ─── Offline settings panel ────────────────────────────────────── */
function OfflineSettings({ accountId, searchQuery = '' }) {
    const { t } = useTranslation()
    const [offlineEnabled, setOfflineEnabled] = useState(false)
    const [loading, setLoading] = useState(true)
    const [mailboxLoading, setMailboxLoading] = useState(false)
    const [mailboxError, setMailboxError] = useState('')
    const [folders, setFolders] = useState([])
    const [labels, setLabels] = useState([])
    const [selectedPrefixes, setSelectedPrefixes] = useState(() => new Set(['all']))
    const [excludedExact, setExcludedExact] = useState(() => new Set())
    const [expanded, setExpanded] = useState(() => new Set(['all', 'group:folders', 'group:labels']))
    const [policyMode, setPolicyMode] = useState('all')
    const [policyValue, setPolicyValue] = useState('')
    const [cacheRawRfc822, setCacheRawRfc822] = useState(true)
    const [saving, setSaving] = useState(false)
    const [message, setMessage] = useState(null)
    const offlineBaselineRef = useRef(null)

    const folderTree = useMemo(() => buildTreeNodes(folders, 'folder'), [folders])
    const labelTree = useMemo(() => buildTreeNodes(labels, 'label'), [labels])

    // Load offline config
    useEffect(() => {
        if (!accountId) { setLoading(false); return }
        let active = true
        apiFetch(`/api/offline/${accountId}/config`)
            .then((r) => r.ok ? r.json() : Promise.reject(r))
            .then((data) => {
                if (!active) return
                const enabled = !!data.enabled
                const polMode = data.initial_sync_policy?.mode || 'all'
                const polVal = data.initial_sync_policy?.value != null ? String(data.initial_sync_policy.value) : ''
                const cacheRaw = data.cache_raw_rfc822 !== false
                setOfflineEnabled(enabled)
                setPolicyMode(polMode)
                setPolicyValue(polVal)
                setCacheRawRfc822(cacheRaw)
                // Reconstruct selected prefixes from download rules
                const rules = Array.isArray(data.download_rules) ? data.download_rules : []
                const prefixes = new Set()
                const excluded = new Set()
                for (const rule of rules) {
                    if (!rule.is_active) continue
                    if (rule.rule_type === 'include_prefix') {
                        if (rule.node_path === '*' && rule.node_type === 'folder') prefixes.add('group:folders')
                        else if (rule.node_path === '*' && rule.node_type === 'label') prefixes.add('group:labels')
                        else prefixes.add(`${rule.node_type}:${rule.node_path}`)
                    } else if (rule.rule_type === 'exclude_exact') {
                        excluded.add(`${rule.node_type}:${rule.node_path}`)
                    }
                }
                if (prefixes.has('group:folders') && prefixes.has('group:labels')) {
                    prefixes.clear()
                    prefixes.add('all')
                }
                if (prefixes.size === 0) prefixes.add('all')
                setSelectedPrefixes(prefixes)
                setExcludedExact(excluded)
                offlineBaselineRef.current = cloneOfflineBaseline({
                    offlineEnabled: enabled,
                    selectedPrefixes: new Set(prefixes),
                    excludedExact: new Set(excluded),
                    policyMode: polMode,
                    policyValue: polVal,
                    cacheRawRfc822: cacheRaw,
                })
                setLoading(false)
            })
            .catch(() => { if (active) setLoading(false) })
        return () => { active = false }
    }, [accountId])

    // Load mailboxes from local cache (no password needed)
    const fetchMailboxes = useCallback(async () => {
        if (!accountId) return
        setMailboxLoading(true)
        setMailboxError('')
        try {
            const res = await apiFetch(`/api/offline/${accountId}/local-mailboxes`)
            if (!res.ok) throw new Error(t('Unable to load mailboxes.'))
            const data = await res.json()
            setFolders(Array.isArray(data.folders) ? data.folders : [])
            setLabels(Array.isArray(data.labels) ? data.labels : [])
        } catch (err) {
            setMailboxError(err?.message || t('Unable to load mailboxes.'))
        } finally {
            setMailboxLoading(false)
        }
    }, [t, accountId])


    useEffect(() => {
        if (offlineEnabled && folders.length === 0 && !mailboxLoading && accountId) {
            fetchMailboxes()
        }
    }, [offlineEnabled, accountId]) // eslint-disable-line react-hooks/exhaustive-deps


    const hasInheritedSelection = (node) => {
        if (selectedPrefixes.has('all')) return true
        if (node.nodeType === 'folder' && selectedPrefixes.has('group:folders')) return true
        if (node.nodeType === 'label' && selectedPrefixes.has('group:labels')) return true
        for (const prefix of selectedPrefixes) {
            if (!prefix.includes(':')) continue
            if (!prefix.startsWith(`${node.nodeType}:`)) continue
            const p = prefix.split(':')[1]
            if (node.valuePath === p || node.valuePath.startsWith(`${p}/`)) return true
        }
        return false
    }

    const isIncluded = (node) => {
        if (!node.real) {
            if (node.key === 'all') return selectedPrefixes.has('all')
            if (node.key === 'group:folders') return selectedPrefixes.has('group:folders')
            if (node.key === 'group:labels') return selectedPrefixes.has('group:labels')
            return false
        }
        return hasInheritedSelection(node) && !excludedExact.has(node.key)
    }

    const toggleNode = (node) => {
        const selected = isIncluded(node)
        if (selected) {
            if (selectedPrefixes.has(node.key)) {
                const next = new Set(selectedPrefixes); next.delete(node.key); setSelectedPrefixes(next); return
            }
            if (node.real && hasInheritedSelection(node)) {
                const nextEx = new Set(excludedExact); nextEx.add(node.key); setExcludedExact(nextEx)
            } else if (!node.real) {
                const next = new Set(selectedPrefixes); next.delete(node.key); setSelectedPrefixes(next)
            }
            return
        }
        if (node.real && hasInheritedSelection(node)) {
            const nextEx = new Set(excludedExact); nextEx.delete(node.key); setExcludedExact(nextEx); return
        }
        const next = new Set(selectedPrefixes); next.add(node.key); setSelectedPrefixes(next)
    }

    const toggleExpand = (key) => {
        const next = new Set(expanded)
        if (next.has(key)) next.delete(key); else next.add(key)
        setExpanded(next)
    }

    const offlineSnapshot = useMemo(
        () => ({
            offlineEnabled,
            selectedPrefixes,
            excludedExact,
            policyMode,
            policyValue,
            cacheRawRfc822,
        }),
        [offlineEnabled, selectedPrefixes, excludedExact, policyMode, policyValue, cacheRawRfc822],
    )

    const offlineDirty = !loading
        && offlineBaselineRef.current != null
        && !offlineStateEquals(offlineSnapshot, offlineBaselineRef.current)

    const persistOfflineSettings = useCallback(async () => {
        if (!accountId) return
        setSaving(true)
        setMessage(null)
        try {
            const includeRules = []
            const addInclude = (nodePath, nodeType, source = 'user') => {
                includeRules.push({ node_path: nodePath, node_type: nodeType, rule_type: 'include_prefix', source })
            }
            if (selectedPrefixes.has('all')) {
                addInclude('*', 'folder', 'inherited')
                addInclude('*', 'label', 'inherited')
            } else {
                if (selectedPrefixes.has('group:folders')) addInclude('*', 'folder', 'inherited')
                if (selectedPrefixes.has('group:labels')) addInclude('*', 'label', 'inherited')
            }
            for (const key of selectedPrefixes) {
                if (!key.includes(':') || key === 'group:folders' || key === 'group:labels') continue
                const [nodeType, nodePath] = key.split(':')
                addInclude(nodePath, nodeType, 'user')
            }
            const excludeRules = Array.from(excludedExact).map((key) => {
                const [nodeType, nodePath] = key.split(':')
                return { node_path: nodePath, node_type: nodeType, rule_type: 'exclude_exact', source: 'user' }
            })
            const dedupe = new Map()
            for (const rule of [...includeRules, ...excludeRules]) {
                dedupe.set(`${rule.node_type}|${rule.rule_type}|${rule.node_path}`, rule)
            }
            const downloadRules = Array.from(dedupe.values())
            const normalizedValue = policyMode === 'all' ? null : Number(policyValue || 0)

            const res = await apiFetch(`/api/offline/${accountId}/config`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    enabled: offlineEnabled,
                    download_rules: downloadRules,
                    initial_sync_policy: {
                        mode: policyMode,
                        value: normalizedValue && normalizedValue > 0 ? normalizedValue : null,
                    },
                    cache_raw_rfc822: cacheRawRfc822,
                }),
            })
            if (!res.ok) throw new Error('Save failed')
            offlineBaselineRef.current = cloneOfflineBaseline({
                offlineEnabled,
                selectedPrefixes,
                excludedExact,
                policyMode,
                policyValue,
                cacheRawRfc822,
            })
            setMessage({ type: 'success', text: t('Offline settings saved.') })
        } catch {
            setMessage({ type: 'error', text: t('Failed to save offline settings.') })
            throw new Error('save_failed')
        } finally {
            setSaving(false)
        }
    }, [t, accountId, offlineEnabled, selectedPrefixes, excludedExact, policyMode, policyValue, cacheRawRfc822])

    const handleSave = () => {
        void persistOfflineSettings().catch((err) => console.warn('[SettingsPage] Settings action failed:', err))
    }

    useSettingsDraft('offline', 'Offline', {
        isDirty: offlineDirty,
        save: persistOfflineSettings,
        revert: () => {
            const base = offlineBaselineRef.current
            if (!base) return
            setOfflineEnabled(base.offlineEnabled)
            setSelectedPrefixes(new Set(base.selectedPrefixes))
            setExcludedExact(new Set(base.excludedExact))
            setPolicyMode(base.policyMode)
            setPolicyValue(base.policyValue)
            setCacheRawRfc822(base.cacheRawRfc822)
        },
    })

    const renderNode = (node, depth = 0) => {
        const hasChildren = Array.isArray(node.children) && node.children.length > 0
        const open = expanded.has(node.key)
        return (
            <div key={node.key} className="sp-off-node">
                <div className="sp-off-node__row" style={{ paddingLeft: `${depth * 14}px` }}>
                    {hasChildren ? (
                        <button type="button" className={`sp-off-chevron ${open ? 'open' : ''}`} onClick={() => toggleExpand(node.key)}>❯</button>
                    ) : (
                        <span className="sp-off-chevron-placeholder" />
                    )}
                    <label className="sp-off-node__label">
                        <input type="checkbox" checked={isIncluded(node)} onChange={() => toggleNode(node)} />
                        <span><HighlightMatch text={node.real ? node.name : t(node.name)} query={searchQuery} /></span>
                    </label>
                </div>
                {hasChildren && open && (
                    <div className="sp-off-node__children">{node.children.map((child) => renderNode(child, depth + 1))}</div>
                )}
            </div>
        )
    }

    const tree = [{
        key: 'all', name: 'all', real: false,
        children: [
            { key: 'group:folders', name: 'Folders', real: false, children: folderTree },
            { key: 'group:labels', name: 'Labels', real: false, children: labelTree },
        ],
    }]

    if (loading) {
        return (
            <div className="sp-section">
                <h2 className="sp-section__title"><HighlightMatch text={t('Offline')} query={searchQuery} /></h2>
                <div className="sp-loading-row"><div className="sp-spinner" /><span>{t('Loading…')}</span></div>
            </div>
        )
    }

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Offline')} query={searchQuery} /></h2>
            <p className="sp-section__desc"><HighlightMatch text={t('Configure offline sync and email caching.')} query={searchQuery} /></p>

            {/* Toggle */}
            <div className="sp-toggle-row">
                <div className="sp-toggle-row__info">
                    <span className="sp-toggle-row__label"><HighlightMatch text={t('Enable Offline Mode')} query={searchQuery} /></span>
                    <span className="sp-toggle-row__sub"><HighlightMatch text={t('Download emails locally for offline access')} query={searchQuery} /></span>
                </div>
                <button
                    type="button"
                    role="switch"
                    aria-checked={offlineEnabled}
                    className={`sp-toggle ${offlineEnabled ? 'on' : ''}`}
                    onClick={() => setOfflineEnabled((v) => !v)}
                >
                    <span className="sp-toggle__knob" />
                </button>
            </div>

            {offlineEnabled && (
                <>
                    <div className="sp-section-divider" style={{ margin: '20px 0' }} />

                    {/* Mailbox selector */}
                    <div className="sp-off-section">
                        <h3 className="sp-off-section__title"><HighlightMatch text={t('Folders & Labels to Sync')} query={searchQuery} /></h3>
                        {mailboxLoading ? (
                            <div className="sp-loading-row"><div className="sp-spinner" /><span>{t('Loading mailboxes…')}</span></div>
                        ) : mailboxError ? (
                            <div className="sp-off-error">
                                <p>{mailboxError}</p>
                                <button type="button" className="sp-ghost-btn" onClick={fetchMailboxes}>{t('Try again')}</button>
                            </div>
                        ) : (
                            <div className="sp-off-tree">{tree.map((node) => renderNode(node))}</div>
                        )}
                    </div>

                    <div className="sp-section-divider" style={{ margin: '20px 0' }} />

                    {/* Download policy */}
                    <div className="sp-off-section">
                        <h3 className="sp-off-section__title"><HighlightMatch text={t('Initial Download Policy')} query={searchQuery} /></h3>
                        <div className="sp-radio-group">
                            {[
                                { value: 'all', label: 'All Emails' },
                                { value: 'by_days', label: 'By Days' },
                                { value: 'by_count', label: 'By Mail Count' },
                            ].map(({ value, label }) => (
                                <label key={value} className="sp-radio-label">
                                    <input
                                        type="radio"
                                        name="offlinePolicyMode"
                                        value={value}
                                        checked={policyMode === value}
                                        onChange={() => setPolicyMode(value)}
                                    />
                                    <HighlightMatch text={t(label)} query={searchQuery} />
                                </label>
                            ))}
                        </div>
                        {policyMode !== 'all' && (
                            <input
                                className="sp-number-input"
                                type="number"
                                min="1"
                                value={policyValue}
                                placeholder={policyMode === 'by_days' ? '30' : '1000'}
                                onChange={(e) => setPolicyValue(e.target.value)}
                            />
                        )}
                        <label className="sp-checkbox-label" style={{ marginTop: '14px' }}>
                            <input
                                type="checkbox"
                                checked={cacheRawRfc822}
                                onChange={(e) => setCacheRawRfc822(e.target.checked)}
                            />
                            <span><HighlightMatch text={t('Cache attachments for offline use')} query={searchQuery} /></span>
                        </label>
                    </div>
                </>
            )}

            {message && (
                <div className={`sp-form-message sp-form-message--${message.type}`} style={{ marginTop: '16px' }}>
                    {message.text}
                </div>
            )}

            <button
                type="button"
                className="sp-save-btn"
                style={{ marginTop: '20px' }}
                disabled={saving || !offlineDirty}
                onClick={handleSave}
            >
                {saving ? t('Saving…') : t('Save Offline Settings')}
            </button>
        </div>
    )
}

/* ─── Links settings panel ──────────────────────────────────────── */
function LinksSettings({ searchQuery = '' }) {
    const { t } = useTranslation()
    const [behavior, setBehavior] = useState('ask')
    const [domainBehaviors, setDomainBehaviors] = useState({})
    const [loading, setLoading] = useState(true)
    const [saving, setSaving] = useState(false)
    const [persistError, setPersistError] = useState(null)
    const [newDomain, setNewDomain] = useState('')
    const [newDomainBehavior, setNewDomainBehavior] = useState('open')
    
    const behaviorBaselineRef = useRef('ask')
    const domainsBaselineRef = useRef({})

    const refresh = useCallback(async () => {
        try {
            const [globalValue, domainValues] = await Promise.all([
                getLinkClickBehavior(),
                getAllDomainLinkBehaviors()
            ])
            const b = globalValue === 'open' || globalValue === 'copy' || globalValue === 'ask' ? globalValue : 'ask'
            const d = domainValues || {}
            
            behaviorBaselineRef.current = b
            domainsBaselineRef.current = d
            
            setBehavior(b)
            setDomainBehaviors(JSON.parse(JSON.stringify(d)))
        } catch (e) {
            console.error(e)
            setBehavior('ask')
        } finally {
            setLoading(false)
        }
    }, [])

    useEffect(() => {
        refresh()
    }, [refresh])

    const handleSave = useCallback(async () => {
        setSaving(true)
        setPersistError(null)
        try {
            // Save global default
            await setLinkClickBehavior(behavior)
            
            // Domain rules are saved one at a time: the backend only exposes
            // set_domain_link_behavior / removeDomainLinkBehavior per domain,
            // so removals and writes are iterated separately below.
            const oldDomains = Object.keys(domainsBaselineRef.current)

            // Remove domains that are no longer in the list
            for (const d of oldDomains) {
                if (!domainBehaviors[d]) {
                    await removeDomainLinkBehavior(d)
                }
            }
            
            // Set all current domains
            for (const [d, val] of Object.entries(domainBehaviors)) {
                await setDomainLinkBehavior(d, val)
            }
            
            behaviorBaselineRef.current = behavior
            domainsBaselineRef.current = JSON.parse(JSON.stringify(domainBehaviors))
        } catch (e) {
            console.error(e)
            setPersistError(t('Could not save link settings.'))
            throw e
        } finally {
            setSaving(false)
        }
    }, [t, behavior, domainBehaviors])

    const isDirty = behavior !== behaviorBaselineRef.current || 
                    JSON.stringify(domainBehaviors) !== JSON.stringify(domainsBaselineRef.current)

    useSettingsDraft('links-manager', 'Links', {
        isDirty,
        save: handleSave,
        revert: () => {
            setBehavior(behaviorBaselineRef.current)
            setDomainBehaviors(JSON.parse(JSON.stringify(domainsBaselineRef.current)))
            setPersistError(null)
        }
    })

    const handleAddDomainRule = useCallback(() => {
        const d = newDomain.trim().toLowerCase()
        if (!d) return
        setDomainBehaviors(prev => ({
            ...prev,
            [d]: newDomainBehavior
        }))
        setNewDomain('')
    }, [newDomain, newDomainBehavior])

    const handleUpdateDomainRule = useCallback((domain, val) => {
        setDomainBehaviors(prev => ({
            ...prev,
            [domain]: val
        }))
    }, [])

    const handleRemoveDomainRule = useCallback((domain) => {
        setDomainBehaviors(prev => {
            const next = { ...prev }
            delete next[domain]
            return next
        })
    }, [])

    if (loading) {
        return (
            <div className="sp-section">
                <h2 className="sp-section__title"><HighlightMatch text={t('Links')} query={searchQuery} /></h2>
                <div className="sp-loading-row">
                    <div className="sp-spinner" />
                    <span>{t('Loading…')}</span>
                </div>
            </div>
        )
    }

    const domainEntries = Object.entries(domainBehaviors).sort((a, b) => a[0].localeCompare(b[0]))

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Links')} query={searchQuery} /></h2>
            <p className="sp-section__desc">
                <HighlightMatch text={t('Manage how external links are handled when clicked inside an email body.')} query={searchQuery} />
            </p>

            <div className="sp-form-field">
                <label htmlFor="sp-link-behavior"><HighlightMatch text={t('Global Default')} query={searchQuery} /></label>
                <select
                    id="sp-link-behavior"
                    value={behavior}
                    onChange={(e) => setBehavior(e.target.value)}
                    disabled={saving}
                >
                    <option value="ask">{t('Ask every time')}</option>
                    <option value="open">{t('Open in default browser')}</option>
                    <option value="copy">{t('Copy link to clipboard')}</option>
                </select>
            </div>

            {persistError && (
                <div className="sp-form-message sp-form-message--error" style={{ marginTop: 12 }}>
                    {persistError}
                </div>
            )}

            <div className="sp-domain-add-form" style={{ 
                marginTop: 32, 
                padding: '24px', 
                background: 'rgba(0,0,0,0.02)', 
                borderRadius: 12,
                border: '1px solid rgba(0,0,0,0.08)'
            }}>
                <h3 className="sp-section__subtitle" style={{ fontSize: '0.9rem', fontWeight: 600, marginBottom: 16 }}>{t('Add Website Exception')}</h3>
                <div style={{ display: 'flex', gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}>
                    <div className="sp-form-field" style={{ margin: 0, flex: 1, minWidth: 200 }}>
                        <label style={{ fontSize: '0.75rem', textTransform: 'uppercase', opacity: 0.6, marginBottom: 6, fontWeight: 600 }}>{t('Domain')}</label>
                        <input 
                            type="text" 
                            className="sp-input" 
                            placeholder={t('e.g. example.com')}
                            value={newDomain}
                            onChange={(e) => setNewDomain(e.target.value)}
                            onKeyDown={(e) => e.key === 'Enter' && handleAddDomainRule()}
                        />
                    </div>
                    <div className="sp-form-field" style={{ margin: 0 }}>
                        <label style={{ fontSize: '0.75rem', textTransform: 'uppercase', opacity: 0.6, marginBottom: 6, fontWeight: 600 }}>{t('Action')}</label>
                        <select 
                            value={newDomainBehavior}
                            onChange={(e) => setNewDomainBehavior(e.target.value)}
                            style={{ 
                                height: 40, 
                                minWidth: 160,
                                padding: '0 12px',
                                display: 'flex',
                                alignItems: 'center',
                                fontSize: '0.85rem'
                            }}
                        >
                            <option value="open">{t('Always Open')}</option>
                            <option value="copy">{t('Always Copy')}</option>
                        </select>
                    </div>
                    <button 
                        type="button" 
                        className="sp-btn sp-btn-primary" 
                        onClick={handleAddDomainRule}
                        disabled={saving || !newDomain.trim()}
                        style={{ 
                            height: 40, 
                            padding: '0 24px', 
                            fontWeight: 600,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center'
                        }}
                    >
                        {t('Add')}
                    </button>
                </div>
            </div>

            {domainEntries.length > 0 && (
                <div className="sp-domain-behaviors-section" style={{ marginTop: 32 }}>
                    <h3 className="sp-section__subtitle" style={{ fontSize: '0.9rem', fontWeight: 600, marginBottom: 16 }}>{t('Customized Website Behaviors')}</h3>
                    <div className="sp-domain-list" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        {domainEntries.map(([domain, db]) => (
                            <div key={domain} className="sp-domain-item" style={{ 
                                display: 'flex', 
                                alignItems: 'center', 
                                justifyContent: 'space-between',
                                padding: '12px 16px',
                                background: 'rgba(0,0,0,0.03)',
                                borderRadius: 10,
                                border: '1px solid rgba(0,0,0,0.05)'
                            }}>
                                <div className="sp-domain-info" style={{ flex: 1 }}>
                                    <div className="sp-domain-name" style={{ fontWeight: 500, fontSize: '0.9rem' }}>{domain}</div>
                                </div>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                                    <select 
                                        value={db} 
                                        onChange={(e) => handleUpdateDomainRule(domain, e.target.value)}
                                        disabled={saving}
                                        style={{ 
                                            fontSize: '0.8rem', 
                                            padding: '6px 12px', 
                                            borderRadius: 6,
                                            background: 'var(--sp-bg-secondary, white)',
                                            color: 'inherit',
                                            border: '1px solid rgba(0,0,0,0.15)',
                                            cursor: 'pointer'
                                        }}
                                    >
                                        <option value="open">{t('Open in browser')}</option>
                                        <option value="copy">{t('Copy to clipboard')}</option>
                                        <option value="ask">{t('Ask every time')}</option>
                                    </select>
                                    <button
                                        type="button"
                                        className="sp-btn-icon"
                                        onClick={() => handleRemoveDomainRule(domain)}
                                        title={t('Remove exception')}
                                        style={{ 
                                            padding: 8,
                                            background: 'transparent',
                                            border: 'none',
                                            cursor: 'pointer',
                                            opacity: 0.4,
                                            fontSize: '1.1rem',
                                            display: 'flex',
                                            alignItems: 'center',
                                            justifyContent: 'center',
                                            transition: 'opacity 0.2s'
                                        }}
                                        onMouseEnter={(e) => e.currentTarget.style.opacity = '0.8'}
                                        onMouseLeave={(e) => e.currentTarget.style.opacity = '0.4'}
                                    >
                                        ✕
                                    </button>
                                </div>
                            </div>
                        ))}
                    </div>
                </div>
            )}

            <button
                type="button"
                className="sp-save-btn"
                style={{ marginTop: 32 }}
                disabled={saving || !isDirty}
                onClick={handleSave}
            >
                {saving ? t('Saving…') : t('Save Link Settings')}
            </button>
        </div>
    )
}

function EncryptedBackupCard({ searchQuery }) {
    const { t, i18n } = useTranslation()
    const id = useId()
    const [mode, setMode] = useState('lightweight')
    const [exportPassphrase, setExportPassphrase] = useState('')
    const [confirmation, setConfirmation] = useState('')
    const [file, setFile] = useState(null)
    const [importPassphrase, setImportPassphrase] = useState('')
    const [summary, setSummary] = useState(null)
    const [busy, setBusy] = useState(false)

    const formatCount = new Intl.NumberFormat(i18n.language)

    const handleExport = async (event) => {
        event.preventDefault()
        if (busy || !exportPassphrase || !confirmation) return
        if (exportPassphrase !== confirmation) {
            notify.warning(t('The backup passphrases do not match.'))
            return
        }

        setBusy(true)
        setExportPassphrase('')
        setConfirmation('')
        try {
            const response = await apiFetch('/api/auth/accounts')
            if (!response.ok) throw new Error(t('Unable to load accounts. Please try again.'))
            const { accounts } = await response.json()
            const { blob, filename } = await exportBackup(exportPassphrase, snapshotBackupSettings(accounts), mode)
            if (isNativeDownloadAvailable()) {
                if (await saveNativeDownload(blob, filename) === 'saved') {
                    notify.info(t('Encrypted backup saved.'))
                }
            } else {
                downloadBlob(blob, filename)
                notify.info(t('Encrypted backup download started.'))
            }
        } catch (error) {
            notify.error(error, { t, fallback: 'Could not export the encrypted backup.' })
        } finally {
            setBusy(false)
        }
    }

    const handleInspect = async (event) => {
        event.preventDefault()
        if (busy || !file || !importPassphrase) return

        setBusy(true)
        setSummary(null)
        setImportPassphrase('')
        try {
            setSummary(await inspectBackup(importPassphrase, file))
        } catch (error) {
            notify.error(error, { t, fallback: 'Could not inspect the encrypted backup.' })
        } finally {
            setBusy(false)
        }
    }

    const handleRestore = async () => {
        if (busy || !file || !summary || !importPassphrase) return

        setBusy(true)
        setImportPassphrase('')
        try {
            const { restored_accounts, missing_accounts, incompatible_accounts = [] } = await restoreBackup(importPassphrase, file)
            if (missing_accounts.length) {
                notify.warning(t('Accounts restored: {{restored}}. Accounts skipped because they are not set up on this device: {{skipped}}.', {
                    restored: restored_accounts.length,
                    skipped: missing_accounts.length,
                }))
            } else {
                notify.info(t('Backup restored. Accounts restored: {{count}}.', { count: restored_accounts.length }))
            }
            if (incompatible_accounts.length) {
                notify.warning(t('Accounts skipped because the provider differs: {{accounts}}.', {
                    accounts: incompatible_accounts.join(', '),
                }))
            }
            setSummary(null)
        } catch (error) {
            notify.error(error, { t, fallback: 'Could not restore the encrypted backup.' })
        } finally {
            setBusy(false)
        }
    }

    return (
        <section aria-labelledby={`${id}-title`} aria-busy={busy} style={{
            marginTop: 24, padding: 16, border: '1px solid var(--c-border-1)', borderRadius: 12,
        }}>
            <h3 id={`${id}-title`} style={{ margin: 0 }}>
                <HighlightMatch text={t('Encrypted Profile Backup (.guvercin-backup)')} query={searchQuery} />
            </h3>
            <p className="sp-section__desc">{t('Save an encrypted backup of your profile. Keep the passphrase to inspect or restore it later.')}</p>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 240px), 1fr))', gap: 20 }}>
                <form className="sp-server-form" onSubmit={handleExport}>
                    <div className="sp-form-field">
                        <label htmlFor={`${id}-mode`}>{t('Backup mode')}</label>
                        <select id={`${id}-mode`} value={mode} disabled={busy} aria-describedby={`${id}-mode-description`}
                            onChange={(event) => setMode(event.target.value)}>
                            <option value="lightweight">{t('Lightweight backup')}</option>
                            <option value="full">{t('Full backup')}</option>
                        </select>
                        <small id={`${id}-mode-description`}>{mode === 'full'
                            ? t('Profile settings, cached email, calendar events, contacts, and tasks.')
                            : t('Profile settings, rules, saved searches, identities, and signatures.')}</small>
                    </div>
                    <div className="sp-form-field">
                        <label htmlFor={`${id}-export`}>{t('New backup passphrase')}</label>
                        <input id={`${id}-export`} type="password" autoComplete="new-password" required disabled={busy}
                            value={exportPassphrase} onChange={(event) => setExportPassphrase(event.target.value)} />
                    </div>
                    <div className="sp-form-field">
                        <label htmlFor={`${id}-confirm`}>{t('Confirm backup passphrase')}</label>
                        <input id={`${id}-confirm`} type="password" autoComplete="new-password" required disabled={busy}
                            value={confirmation} onChange={(event) => setConfirmation(event.target.value)} />
                    </div>
                    <button type="submit" className="sp-save-btn" disabled={busy}>{t('Export backup')}</button>
                </form>
                <form className="sp-server-form" onSubmit={handleInspect}>
                    <div className="sp-form-field">
                        <label htmlFor={`${id}-file`}>{t('Backup file')}</label>
                        <input id={`${id}-file`} type="file" accept=".guvercin-backup" required disabled={busy}
                            style={{ maxWidth: '100%' }} onChange={(event) => {
                                setFile(event.target.files[0] ?? null)
                                setSummary(null)
                                setImportPassphrase('')
                            }} />
                    </div>
                    <div className="sp-form-field">
                        <label htmlFor={`${id}-import`}>{t('Backup passphrase')}</label>
                        <input id={`${id}-import`} type="password" autoComplete="off" required disabled={busy}
                            value={importPassphrase} onChange={(event) => setImportPassphrase(event.target.value)} />
                    </div>
                    <button type="submit" className="sp-save-btn" disabled={busy || !file}>{t('Inspect backup')}</button>
                    {summary && (
                        <div className="sp-form-message" style={{ border: '1px solid var(--c-border-1)' }}>
                            <div role="status">
                                <strong>{t('Backup preview')}</strong>
                                <div>{summary.mode === 'full' ? t('Full backup') : t('Lightweight backup')}</div>
                                <div>{t('Created {{date}} · Format version {{version}}', {
                                    date: new Date(summary.created_at).toLocaleString(i18n.language),
                                    version: summary.version,
                                })}</div>
                                <div>{t('Accounts: {{accounts}} · Rules: {{rules}} · Saved searches: {{searches}} · Identities: {{identities}} · Signatures: {{signatures}}', {
                                    accounts: summary.account_count,
                                    rules: summary.rules_count,
                                    searches: summary.saved_searches_count,
                                    identities: summary.identities_count,
                                    signatures: summary.signatures_count,
                                })}</div>
                                {summary.mode === 'full' && (
                                    <>
                                        <div>{t('Messages: {{messages}} · Calendar events: {{events}} · Contacts: {{contacts}} · Tasks: {{tasks}}', {
                                            messages: formatCount.format(summary.message_count),
                                            events: formatCount.format(summary.calendar_count),
                                            contacts: formatCount.format(summary.contact_count),
                                            tasks: formatCount.format(summary.task_count),
                                        })}</div>
                                        <div>{t('Compressed payload: {{payload}} bytes · Uncompressed: {{uncompressed}} bytes', {
                                            payload: formatCount.format(summary.payload_bytes),
                                            uncompressed: formatCount.format(summary.uncompressed_bytes),
                                        })}</div>
                                    </>
                                )}
                            </div>
                            <p>{t('Restore merges backup data into matching accounts on this device. Enter the backup passphrase again to restore.')}</p>
                            <button type="button" className="sp-save-btn" disabled={busy || !importPassphrase} onClick={handleRestore}>
                                {t('Restore backup')}
                            </button>
                        </div>
                    )}
                </form>
            </div>
        </section>
    )
}

function LocalDiagnosticsCard({ searchQuery }) {
    const { t } = useTranslation()
    const id = useId()
    const [busy, setBusy] = useState(false)

    const handleExportDiagnostics = async () => {
        if (busy) return
        setBusy(true)
        try {
            const { status } = await exportDiagnosticsBundle()
            if (status === 'saved') {
                notify.success(t('Local diagnostics saved.'))
            } else if (status === 'started') {
                notify.success(t('Local diagnostics download started.'))
            }
        } catch (error) {
            notify.error(error, { t, fallback: 'Could not export local diagnostics.' })
        } finally {
            setBusy(false)
        }
    }

    return (
        <section aria-labelledby={`${id}-title`} aria-busy={busy} style={{
            marginTop: 24, padding: 16, border: '1px solid var(--c-border-1)', borderRadius: 12,
        }}>
            <h3 id={`${id}-title`} style={{ margin: 0 }}>
                <HighlightMatch text={t('Local Diagnostics')} query={searchQuery} />
            </h3>
            <p className="sp-section__desc">
                <HighlightMatch
                    text={t('Export a redacted local diagnostics report for troubleshooting. Passwords, tokens, email addresses, and message contents are never included.')}
                    query={searchQuery}
                />
            </p>
            <button
                type="button"
                className="sp-save-btn"
                onClick={handleExportDiagnostics}
                disabled={busy}
            >
                {busy ? t('Exporting…') : t('Export Local Diagnostics')}
            </button>
        </section>
    )
}

function MailImportCard({ accountId, searchQuery }) {
    const { t } = useTranslation()
    const id = useId()
    const [open, setOpen] = useState(false)

    return (
        <section aria-labelledby={`${id}-title`} style={{
            marginTop: 24, padding: 16, border: '1px solid var(--c-border-1)', borderRadius: 12,
        }}>
            <h3 id={`${id}-title`} style={{ margin: 0 }}>
                <HighlightMatch text={t('Import MBOX / EML')} query={searchQuery} />
            </h3>
            <p className="sp-section__desc">
                <HighlightMatch
                    text={t('Import messages from an .mbox or .eml file, such as an export from Thunderbird or Apple Mail, into this account’s local mail cache.')}
                    query={searchQuery}
                />
            </p>
            <button
                type="button"
                className="sp-save-btn"
                onClick={() => setOpen(true)}
                disabled={!accountId}
                aria-haspopup="dialog"
            >
                {t('Import Mail…')}
            </button>
            {!accountId && (
                <p className="sp-section__desc">{t('Select an account to import mail into.')}</p>
            )}
            <MailImportModal open={open && Boolean(accountId)} accountId={accountId} onClose={() => setOpen(false)} />
        </section>
    )
}

/* ─── Encryption settings panel ─────────────────────────────────── */
function EncryptionSettings({ accountId, searchQuery = '' }) {
    const { t } = useTranslation()
    const [dataEncrypted, setDataEncrypted] = useState(null)
    const [loading, setLoading] = useState(true)

    useEffect(() => {
        let active = true
        apiFetch('/api/security/settings')
            .then((r) => r.ok ? r.json() : Promise.reject(r))
            .then((data) => { if (active) setDataEncrypted(data.data_encrypted !== false) })
            .catch((err) => console.warn('[SettingsPage] Could not load the encryption status:', err))
            .finally(() => { if (active) setLoading(false) })
        return () => { active = false }
    }, [])

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Encryption')} query={searchQuery} /></h2>
            <p className="sp-section__desc">
                <HighlightMatch text={t('Control how your data is protected at rest.')} query={searchQuery} />
            </p>
            {loading ? (
                <div className="sp-loading-row"><div className="sp-spinner" /><span>{t('Loading…')}</span></div>
            ) : (
                <div className="sp-toggle-row">
                    <div className="sp-toggle-row__info">
                        <span className="sp-toggle-row__label">
                            <HighlightMatch text={t('Encrypt stored data')} query={searchQuery} />
                        </span>
                        {dataEncrypted && (
                            <span className="sp-toggle-row__sub">
                                <HighlightMatch text={t('AES-256 (SQLCipher + XChaCha20) — all local data is encrypted')} query={searchQuery} />
                            </span>
                        )}
                    </div>
                    <span role="status">
                        {dataEncrypted === null ? t('Unknown') : dataEncrypted ? t('Enabled') : t('Disabled')}
                    </span>
                </div>
            )}
            <PgpKeyManager
                accountId={accountId}
                highlight={(text) => <HighlightMatch text={text} query={searchQuery} />}
            />
            <EncryptedBackupCard searchQuery={searchQuery} />
            <MailImportCard accountId={accountId} searchQuery={searchQuery} />
            <LocalDiagnosticsCard searchQuery={searchQuery} />
        </div>
    )
}


/* ─── Blocked Senders setting panel ─────────────────────────────────── */
function BlockedSendersSettings({ accountId, searchQuery = '' }) {
    const { t } = useTranslation()
    const [rules, setRules] = useState([])
    const [loading, setLoading] = useState(true)
    const [actioning, setActioning] = useState(false)
    const [updatingRuleId, setUpdatingRuleId] = useState(null)
    const [message, setMessage] = useState(null)
    const [newSender, setNewSender] = useState('')
    const [newAction, setNewAction] = useState('Trash')
    const [folders, setFolders] = useState([])
    const [newTargetFolder, setNewTargetFolder] = useState('')
    // Pending action changes for existing rules (key: rule.id, value: actionKey)
    const [pendingActions, setPendingActions] = useState({})

    const fetchRules = useCallback(async () => {
        if (!accountId) return
        setLoading(true)
        try {
            const res = await apiFetch(`/api/offline/${accountId}/blocked-senders`)
            if (res.ok) setRules(await res.json())
        } catch (e) {
            setMessage({ type: 'error', text: t('Failed to load blocked senders') })
        } finally {
            setLoading(false)
        }
    }, [t, accountId])

    const fetchFolders = useCallback(async () => {
        if (!accountId) return
        try {
            const res = await apiFetch(`/api/offline/${accountId}/local-mailboxes`)
            if (res.ok) {
                const data = await res.json()
                const f = Array.isArray(data.folders) ? data.folders : []
                setFolders(f)
                if (f.length > 0) setNewTargetFolder((prev) => prev || f[0])
            }
        } catch (e) { console.debug('[SettingsPage] Failed to parse settings value:', e) }
    }, [accountId])

    useEffect(() => {
        fetchRules()
        fetchFolders()
    }, [fetchRules, fetchFolders])

    const unblock = async (id) => {
        if (!accountId) return
        setActioning(true)
        setMessage(null)
        try {
            const res = await apiFetch(`/api/offline/${accountId}/blocked-senders/${id}`, { method: 'DELETE' })
            if (!res.ok) throw new Error()
            setRules((prev) => prev.filter((r) => r.id !== id))
            setMessage({ type: 'success', text: t('Unblocked successfully.') })
        } catch {
            setMessage({ type: 'error', text: t('Failed to unblock sender.') })
        } finally {
            setActioning(false)
        }
    }

    const patchRuleAction = async (rule, actionKey, folderPath) => {
        if (!accountId) return
        let folderForMove = folderPath
        if (actionKey === 'Folder') {
            folderForMove = folderForMove || rule.target_folder || folders[0] || ''
            if (!folderForMove) {
                setMessage({ type: 'error', text: t('Please select a specific folder.') })
                return
            }
        }
        const payload = buildBlockedSenderActionPayload(actionKey, actionKey === 'Folder' ? folderForMove : undefined)
        if (!payload) {
            setMessage({ type: 'error', text: t('Please select a specific folder.') })
            return
        }
        setUpdatingRuleId(rule.id)
        setMessage(null)
        try {
            const res = await apiFetch(`/api/offline/${accountId}/blocked-senders/${rule.id}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action_type: payload.action_type,
                    target_folder: payload.target_folder,
                }),
            })
            if (!res.ok) throw new Error()
            const updated = await res.json()
            setRules((prev) => prev.map((r) => (r.id === rule.id ? updated : r)))
            setMessage({ type: 'success', text: t('Rule updated.') })
        } catch {
            setMessage({ type: 'error', text: t('Failed to update rule.') })
            await fetchRules()
        } finally {
            setUpdatingRuleId(null)
        }
    }

    const addRule = async (e) => {
        e.preventDefault()
        if (!accountId || !newSender) return
        setActioning(true)
        setMessage(null)
        const payload = buildBlockedSenderActionPayload(newAction, newAction === 'Folder' ? newTargetFolder : undefined)
        if (!payload) {
            setMessage({ type: 'error', text: t('Please select a specific folder.') })
            setActioning(false)
            return
        }

        try {
            const res = await apiFetch(`/api/offline/${accountId}/blocked-senders`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    sender: newSender.trim(),
                    action_type: payload.action_type,
                    target_folder: payload.target_folder,
                    apply_to_existing: false,
                }),
            })
            if (!res.ok) throw new Error()
            const created = await res.json()
            setRules((prev) => [created, ...prev])
            setNewSender('')
            setMessage({ type: 'success', text: t('Added to blocked list.') })
        } catch {
            setMessage({ type: 'error', text: t('Failed to add block rule.') })
        } finally {
            setActioning(false)
        }
    }

    const rowBusy = (id) => actioning || updatingRuleId === id

    if (loading) {
        return (
            <div className="sp-section">
                <h2 className="sp-section__title"><HighlightMatch text={t('Blocked Senders')} query={searchQuery} /></h2>
                <div className="sp-loading-row"><div className="sp-spinner" /><span>{t('Loading…')}</span></div>
            </div>
        )
    }

    const selectStyle = {
        minWidth: '140px',
        width: 'auto',
        border: '1px solid var(--border-color)',
        padding: '0 12px',
        borderRadius: '6px',
        backgroundColor: 'var(--bg-secondary)',
        color: 'var(--text-color)',
    }

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Blocked Senders')} query={searchQuery} /></h2>
            <p className="sp-section__desc"><HighlightMatch text={t('Manage email addresses that are automatically deleted, moved to spam, or archived.')} query={searchQuery} /></p>

            <form onSubmit={addRule} className="sp-add-block-form" style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '20px' }}>
                <input
                    type="text"
                    className="sp-search-input"
                    placeholder="example@spam.com"
                    value={newSender}
                    onChange={(e) => setNewSender(e.target.value)}
                    style={{ flex: '1 1 180px', border: '1px solid var(--border-color)', padding: '0 12px', borderRadius: '6px', backgroundColor: 'var(--bg-secondary)', color: 'var(--text-color)' }}
                    required
                />
                <select
                    className="sp-search-input"
                    value={newAction}
                    onChange={(e) => setNewAction(e.target.value)}
                    style={selectStyle}
                >
                    <option value="Trash">{t('Move to Trash')}</option>
                    <option value="Spam">{t('Move to Spam')}</option>
                    <option value="Delete">{t('Delete')}</option>
                    <option value="Archive">{t('Archive')}</option>
                    <option value="Folder">{t('Move to Folder...')}</option>
                </select>

                {newAction === 'Folder' && (
                    <select
                        className="sp-search-input"
                        value={newTargetFolder}
                        onChange={(e) => setNewTargetFolder(e.target.value)}
                        style={selectStyle}
                    >
                        <option value="" disabled>{t('Select Folder...')}</option>
                        {folders.map((f) => (
                            <option key={f} value={f}>{f.split('/').pop() || f}</option>
                        ))}
                    </select>
                )}

                <button type="submit" className="sp-save-btn" disabled={actioning} style={{ padding: '0 16px', margin: 0, height: '36px' }}>{t('Add')}</button>
            </form>

            <div className="sp-block-list" style={{ border: '1px solid var(--border-color)', borderRadius: '6px', overflow: 'hidden' }}>
                {rules.length === 0 ? (
                    <div style={{ padding: '16px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '13px' }}>
                        {t('No blocked senders.')}
                    </div>
                ) : (
                    rules.map((r) => {
                        const currentActionKey = pendingActions[r.id] || blockedRuleToActionKey(r)
                        const busy = rowBusy(r.id)
                        return (
                            <div
                                key={r.id}
                                style={{
                                    display: 'flex',
                                    flexWrap: 'wrap',
                                    justifyContent: 'space-between',
                                    alignItems: 'center',
                                    gap: '10px',
                                    padding: '10px 16px',
                                    borderBottom: '1px solid var(--border-color)',
                                    fontSize: '13px',
                                }}
                            >
                                <div style={{ flex: '1 1 160px', minWidth: 0 }}>
                                    <div style={{ fontWeight: 500, color: 'var(--text-color)' }}>{r.sender}</div>
                                    <div style={{ color: 'var(--text-muted)', fontSize: '12px', marginTop: '2px' }}>
                                        {r.action_type === 'delete' ? t('Delete immediately') : `Move to ${r.target_folder || '—'}`}
                                    </div>
                                </div>
                                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' }}>
                                    <select
                                        className="sp-search-input"
                                        value={currentActionKey}
                                        disabled={busy}
                                        onChange={(e) => {
                                            const next = e.target.value
                                            if (next === 'Folder') {
                                                // Show folder dropdown, don't call API yet
                                                setPendingActions(prev => ({ ...prev, [r.id]: 'Folder' }))
                                                return
                                            }
                                            // For other actions, update immediately and clear pending
                                            setPendingActions(prev => { const p = { ...prev }; delete p[r.id]; return p })
                                            void patchRuleAction(r, next, undefined)
                                        }}
                                        style={selectStyle}
                                        aria-label={t('Action for blocked sender')}
                                    >
                                        <option value="Trash">{t('Move to Trash')}</option>
                                        <option value="Spam">{t('Move to Spam')}</option>
                                        <option value="Delete">{t('Delete')}</option>
                                        <option value="Archive">{t('Archive')}</option>
                                        <option value="Folder">{t('Move to Folder...')}</option>
                                    </select>
                                    {currentActionKey === 'Folder' && (() => {
                                        const tf = r.target_folder || ''
                                        const rowFolderOpts = tf && !folders.includes(tf) ? [tf, ...folders] : folders
                                        const folderValue = rowFolderOpts.includes(tf) ? tf : (rowFolderOpts[0] || '')
                                        return (
                                            <select
                                                className="sp-search-input"
                                                value={folderValue}
                                                disabled={busy || rowFolderOpts.length === 0}
                                                onChange={(e) => {
                                                    // Clear pending action and call API
                                                    setPendingActions(prev => { const p = { ...prev }; delete p[r.id]; return p })
                                                    void patchRuleAction(r, 'Folder', e.target.value)
                                                }}
                                                style={selectStyle}
                                                aria-label={t('Target folder')}
                                            >
                                                {rowFolderOpts.length === 0 ? (
                                                    <option value="">{t('No folders')}</option>
                                                ) : (
                                                    rowFolderOpts.map((f) => (
                                                        <option key={f} value={f}>{f.split('/').pop() || f}</option>
                                                    ))
                                                )}
                                            </select>
                                        )
                                    })()}
                                    <button
                                        type="button"
                                        onClick={() => unblock(r.id)}
                                        disabled={busy}
                                        className="sp-save-btn"
                                        style={{ padding: '0 16px', margin: 0, height: '36px', backgroundColor: '#ffdd6e', borderColor: '#ffc107' }}
                                    >
                                        {t('Unblock')}
                                    </button>
                                </div>
                            </div>
                        )
                    })
                )}
            </div>

            {message && (
                <div className={`sp-form-message sp-form-message--${message.type}`} style={{ marginTop: '16px' }}>
                    {message.text}
                </div>
            )}
        </div>
    )
}

function isLabelMailbox(value) {
    return /^(Labels|Etiketler|\[Labels\])(\/|$)/i.test((value || '').trim())
}
function isMailboxSectionRoot(value) {
    return ['Folders', 'Etiketler', 'Labels', '[Labels]'].includes((value || '').trim())
}
const MAILBOX_COUNT_DISPLAY_OPTIONS = [
    { value: 'unread_only', label: 'Unread count only' },
    { value: 'total_only', label: 'Total count only' },
    { value: 'both', label: 'Both counts' },
    { value: 'none', label: 'Hide counts' },
]

function MailboxListCountDisplaySettings({ accountId, onRefreshAccount, searchQuery = '' }) {
    const { t } = useTranslation()
    const [mode, setMode] = useState('both')
    const [loading, setLoading] = useState(true)
    const [saving, setSaving] = useState(false)
    const [message, setMessage] = useState(null)
    const baselineModeRef = useRef(null)

    useEffect(() => {
        if (!accountId) {
            setLoading(false)
            return
        }
        let active = true
        apiFetch(`/api/account/${accountId}/settings`, { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : Promise.reject(r)))
            .then((data) => {
                if (!active) return
                const m = ((data.mailboxCountDisplay ?? data.mailbox_count_display) || 'both').toString().toLowerCase()
                const next = ['unread_only', 'total_only', 'both', 'none'].includes(m) ? m : 'both'
                baselineModeRef.current = next
                setMode(next)
                setLoading(false)
            })
            .catch(() => {
                if (active) setLoading(false)
            })
        return () => {
            active = false
        }
    }, [accountId])

    const modeRef = useRef(mode)
    useLayoutEffect(() => {
        modeRef.current = mode
    }, [mode])

    const persistMailboxCountMode = useCallback(async () => {
        if (!accountId) return
        setSaving(true)
        setMessage(null)
        try {
            const current = modeRef.current
            const resp = await apiFetch(`/api/account/${accountId}/mailbox-count-display`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ mode: current }),
            })
            if (!resp.ok) throw new Error('Save failed')
            baselineModeRef.current = current
            setMessage({ type: 'success', text: t('Sidebar counts preference saved.') })
            if (onRefreshAccount) onRefreshAccount()
        } catch {
            setMessage({ type: 'error', text: t('Failed to save.') })
            throw new Error('save_failed')
        } finally {
            setSaving(false)
        }
    }, [t, accountId, onRefreshAccount])

    const handleSave = () => {
        void persistMailboxCountMode().catch((err) => console.warn('[SettingsPage] Settings action failed:', err))
    }

    const countDirty = !loading && baselineModeRef.current != null && mode !== baselineModeRef.current
    useSettingsDraft('mailbox-count-display', 'Sidebar counts', {
        isDirty: countDirty,
        save: persistMailboxCountMode,
        revert: () => {
            if (baselineModeRef.current != null) setMode(baselineModeRef.current)
        },
    })

    if (loading) {
        return (
            <div className="sp-section">
                <div className="sp-loading-row">
                    <div className="sp-spinner" />
                    <span>{t('Loading…')}</span>
                </div>
            </div>
        )
    }

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Sidebar mail counts')} query={searchQuery} /></h2>
            <p className="sp-section__desc">
                <HighlightMatch text={t('Choose how unread and total message counts appear next to each mailbox and label in the sidebar.')} query={searchQuery} />
            </p>
            <div className="sp-radio-group sp-radio-group--stacked">
                {MAILBOX_COUNT_DISPLAY_OPTIONS.map((opt) => (
                    <label key={opt.value} className="sp-radio-label">
                        <input
                            type="radio"
                            name="mailboxCountDisplay"
                            value={opt.value}
                            checked={mode === opt.value}
                            onChange={() => setMode(opt.value)}
                        />
                        <HighlightMatch text={t(opt.label)} query={searchQuery} />
                    </label>
                ))}
            </div>
            {message && (
                <div className={`sp-form-message sp-form-message--${message.type}`} style={{ marginTop: 16 }}>
                    {message.text}
                </div>
            )}
            <button type="button" className="sp-save-btn" style={{ marginTop: 20 }} onClick={handleSave} disabled={saving || !countDirty}>
                {saving ? t('Saving…') : t('Save')}
            </button>
        </div>
    )
}

/* ─── Mailbox and Label list (order) settings ────────────────────────── */
function MailboxOrderSettings({ accountId, onRefreshAccount, searchQuery = '' }) {
    const { t } = useTranslation()
    const [mailboxes, setMailboxes] = useState([])
    const [loading, setLoading] = useState(true)
    const [saving, setSaving] = useState(false)
    const [message, setMessage] = useState(null)
    const baselineMailboxJsonRef = useRef(null)
    const mailboxesRef = useRef(mailboxes)
    useLayoutEffect(() => {
        mailboxesRef.current = mailboxes
    }, [mailboxes])

    const loadSettings = useCallback(async () => {
        if (!accountId) return
        setLoading(true)
        try {
            const [boxRes, setRes] = await Promise.all([
                apiFetch(`/api/offline/${accountId}/local-mailboxes`, { cache: 'no-store' }),
                apiFetch(`/api/account/${accountId}/settings`, { cache: 'no-store' }),
            ])
            const boxData = await boxRes.json()
            const setData = await setRes.json()

            const normalized = normalizeMailboxResponse(boxData)
            let list = dedupeStringsCaseInsensitive(normalized.allMailboxes).filter(
                (m) => !isLabelMailbox(m) && !isMailboxSectionRoot(m),
            )

            const savedOrder = parseSavedOrderFromSettings(setData, 'mailboxOrder', 'mailbox_order')
            list = sortWithSavedOrder(list, savedOrder, compareMailboxesDefaultOrder)
            baselineMailboxJsonRef.current = JSON.stringify(list)
            setMailboxes(list)
        } catch (err) {
            console.error(err)
        } finally {
            setLoading(false)
        }
    }, [accountId])

    useEffect(() => {
        loadSettings()
    }, [loadSettings])

    const move = (index, direction) => {
        const next = [...mailboxes]
        const target = index + direction
        if (target < 0 || target >= next.length) return
        const [moved] = next.splice(index, 1)
        next.splice(target, 0, moved)
        setMailboxes(next)
    }

    const persistMailboxOrder = useCallback(async () => {
        if (!accountId) return
        setSaving(true)
        setMessage(null)
        try {
            const order = mailboxesRef.current
            const resp = await apiFetch(`/api/account/${accountId}/mailbox-order`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ order }),
            })
            if (!resp.ok) throw new Error('Save failed')
            baselineMailboxJsonRef.current = JSON.stringify(order)
            setMessage({ type: 'success', text: t('Mailbox order saved.') })
            if (onRefreshAccount) onRefreshAccount()
        } catch (err) {
            setMessage({ type: 'error', text: t('Error: {{detail}}', { detail: err.message }) })
            throw err
        } finally {
            setSaving(false)
        }
    }, [t, accountId, onRefreshAccount])

    const handleSave = () => {
        void persistMailboxOrder().catch((err) => console.warn('[SettingsPage] Settings action failed:', err))
    }

    const orderDirty = !loading
        && baselineMailboxJsonRef.current != null
        && JSON.stringify(mailboxes) !== baselineMailboxJsonRef.current
    useSettingsDraft('mailbox-order', 'Mailbox order', {
        isDirty: orderDirty,
        save: persistMailboxOrder,
        revert: () => {
            const raw = baselineMailboxJsonRef.current
            if (raw != null) setMailboxes(JSON.parse(raw))
        },
    })

    const handleReset = () => {
        setMailboxes((prev) => sortWithSavedOrder([...prev], [], compareMailboxesDefaultOrder))
    }

    if (loading) return <div className="sp-section"><div className="sp-loading-row"><div className="sp-spinner" /><span>{t('Loading…')}</span></div></div>

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Mailbox list')} query={searchQuery} /></h2>
            <p className="sp-section__desc"><HighlightMatch text={t('Use the arrows to reorder mailboxes in the sidebar.')} query={searchQuery} /></p>
            <div className="sp-order-list">
                {mailboxes.map((m, i) => (
                    <div key={m} className="sp-order-item">
                        <span className="sp-order-item__label"><HighlightMatch text={m.split('/').pop() || m} query={searchQuery} /></span>
                        <div className="sp-order-item__actions">
                            <button onClick={() => move(i, -1)} disabled={i === 0}>↑</button>
                            <button onClick={() => move(i, 1)} disabled={i === mailboxes.length - 1}>↓</button>
                        </div>
                    </div>
                ))}
            </div>
            {message && <div className={`sp-form-message sp-form-message--${message.type}`} style={{marginTop: 16}}>{message.text}</div>}
            <div style={{display: 'flex', gap: 12, marginTop: 20}}>
                <button className="sp-save-btn" onClick={handleSave} disabled={saving || !orderDirty}>{t('Save Order')}</button>
                <button className="sp-save-btn" style={{background: 'var(--c-surface-3)', color: 'var(--c-text-1)'}} onClick={handleReset} disabled={saving}>{t('Reset to Default')}</button>
            </div>
        </div>
    )
}

function LabelOrderSettings({ accountId, onRefreshAccount, searchQuery = '' }) {
    const { t } = useTranslation()
    const [labels, setLabels] = useState([])
    const [loading, setLoading] = useState(true)
    const [saving, setSaving] = useState(false)
    const [message, setMessage] = useState(null)
    const baselineLabelsJsonRef = useRef(null)
    const labelsRef = useRef(labels)
    useLayoutEffect(() => {
        labelsRef.current = labels
    }, [labels])

    const loadSettings = useCallback(async () => {
        if (!accountId) return
        setLoading(true)
        try {
            const [boxRes, setRes] = await Promise.all([
                apiFetch(`/api/offline/${accountId}/local-mailboxes`, { cache: 'no-store' }),
                apiFetch(`/api/account/${accountId}/settings`, { cache: 'no-store' }),
            ])
            const boxData = await boxRes.json()
            const setData = await setRes.json()

            const normalized = normalizeMailboxResponse(boxData)
            let list = dedupeStringsCaseInsensitive(normalized.labels)

            const savedOrder = parseSavedOrderFromSettings(setData, 'labelOrder', 'label_order')
            list = sortWithSavedOrder(list, savedOrder, (a, b) => a.localeCompare(b))
            baselineLabelsJsonRef.current = JSON.stringify(list)
            setLabels(list)
        } catch (err) {
            console.error(err)
        } finally {
            setLoading(false)
        }
    }, [accountId])

    useEffect(() => {
        loadSettings()
    }, [loadSettings])

    const move = (index, direction) => {
        const next = [...labels]
        const target = index + direction
        if (target < 0 || target >= next.length) return
        const [moved] = next.splice(index, 1)
        next.splice(target, 0, moved)
        setLabels(next)
    }

    const persistLabelOrder = useCallback(async () => {
        if (!accountId) return
        setSaving(true)
        setMessage(null)
        try {
            const order = labelsRef.current
            const resp = await apiFetch(`/api/account/${accountId}/label-order`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ order }),
            })
            if (!resp.ok) throw new Error('Save failed')
            baselineLabelsJsonRef.current = JSON.stringify(order)
            setMessage({ type: 'success', text: t('Label order saved.') })
            if (onRefreshAccount) onRefreshAccount()
        } catch (err) {
            setMessage({ type: 'error', text: t('Error: {{detail}}', { detail: err.message }) })
            throw err
        } finally {
            setSaving(false)
        }
    }, [t, accountId, onRefreshAccount])

    const handleSave = () => {
        void persistLabelOrder().catch((err) => console.warn('[SettingsPage] Settings action failed:', err))
    }

    const labelOrderDirty = !loading
        && baselineLabelsJsonRef.current != null
        && JSON.stringify(labels) !== baselineLabelsJsonRef.current
    useSettingsDraft('label-order', 'Label order', {
        isDirty: labelOrderDirty,
        save: persistLabelOrder,
        revert: () => {
            const raw = baselineLabelsJsonRef.current
            if (raw != null) setLabels(JSON.parse(raw))
        },
    })

    const handleReset = () => {
        setLabels((prev) => sortWithSavedOrder([...prev], [], (a, b) => a.localeCompare(b)))
    }

    if (loading) return <div className="sp-section"><div className="sp-loading-row"><div className="sp-spinner" /><span>{t('Loading…')}</span></div></div>

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Label list')} query={searchQuery} /></h2>
            <p className="sp-section__desc"><HighlightMatch text={t('Reorder labels in the sidebar using the arrows below.')} query={searchQuery} /></p>
            <div className="sp-order-list">
                {labels.length === 0 && <div className="sp-empty-row">{t('No labels found.')}</div>}
                {labels.map((m, i) => (
                    <div key={m} className="sp-order-item">
                        <span className="sp-order-item__label"><HighlightMatch text={m.split('/').pop() || m} query={searchQuery} /></span>
                        <div className="sp-order-item__actions">
                            <button onClick={() => move(i, -1)} disabled={i === 0}>↑</button>
                            <button onClick={() => move(i, 1)} disabled={i === labels.length - 1}>↓</button>
                        </div>
                    </div>
                ))}
            </div>
            {message && <div className={`sp-form-message sp-form-message--${message.type}`} style={{marginTop: 16}}>{message.text}</div>}
            <div style={{display: 'flex', gap: 12, marginTop: 20}}>
                <button className="sp-save-btn" onClick={handleSave} disabled={saving || !labelOrderDirty}>{t('Save Order')}</button>
                <button className="sp-save-btn" style={{background: 'var(--c-surface-3)', color: 'var(--c-text-1)'}} onClick={handleReset} disabled={saving}>{t('Reset to Default')}</button>
            </div>
        </div>
    )
}
/* ─── Content renderer ──────────────────────────────────────────── */
/* ─── Compose & Send settings panel ─────────────────────────────── */
function ComposeSettings({ accountId, searchQuery = '' }) {
    const { t } = useTranslation()
    const [settings, setSettings] = useState(() => getComposeSettings(accountId))
    const [saving, setSaving] = useState(false)
    const [message, setMessage] = useState(null)
    const baselineRef = useRef(null)

    useEffect(() => {
        const loaded = getComposeSettings(accountId)
        baselineRef.current = loaded
        setSettings(loaded)
        setMessage(null)
    }, [accountId])

    const settingsRef = useRef(settings)
    useLayoutEffect(() => {
        settingsRef.current = settings
    }, [settings])

    const update = (patch) => setSettings((prev) => ({ ...prev, ...patch }))

    const persist = useCallback(async () => {
        setSaving(true)
        setMessage(null)
        try {
            const saved = saveComposeSettings(accountId, settingsRef.current)
            baselineRef.current = saved
            setSettings(saved)
            setMessage({ type: 'success', text: t('Compose preferences saved.') })
        } catch {
            setMessage({ type: 'error', text: t('Failed to save.') })
            throw new Error('save_failed')
        } finally {
            setSaving(false)
        }
    }, [t, accountId])

    const dirty = baselineRef.current != null
        && JSON.stringify(settings) !== JSON.stringify(baselineRef.current)

    useSettingsDraft('compose-settings', 'Compose & Send', {
        isDirty: dirty,
        save: persist,
        revert: () => {
            if (baselineRef.current != null) setSettings(baselineRef.current)
        },
    })

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Compose & Send')} query={searchQuery} /></h2>
            <p className="sp-section__desc">
                <HighlightMatch text={t('Preferences applied to new messages, replies and forwards.')} query={searchQuery} />
            </p>

            {/* Default format */}
            <h4 className="sp-section__title" style={{ fontSize: '1rem', marginTop: 8 }}>
                <HighlightMatch text={t('Default format')} query={searchQuery} />
            </h4>
            <div className="sp-radio-group sp-radio-group--stacked">
                <label className="sp-radio-label">
                    <input type="radio" name="composeFormat" checked={settings.defaultFormat === 'plain'} onChange={() => update({ defaultFormat: 'plain' })} />
                    <HighlightMatch text={t('Plain text')} query={searchQuery} />
                </label>
                <label className="sp-radio-label">
                    <input type="radio" name="composeFormat" checked={settings.defaultFormat === 'html'} onChange={() => update({ defaultFormat: 'html' })} />
                    <HighlightMatch text={t('Rich text (HTML)')} query={searchQuery} />
                </label>
            </div>

            {/* Default font (HTML) */}
            <h4 className="sp-section__title" style={{ fontSize: '1rem', marginTop: 20 }}>
                <HighlightMatch text={t('Default font (HTML messages)')} query={searchQuery} />
            </h4>
            <div className="sp-form-field" style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <span className="sp-section__hint">{t('Font family')}</span>
                    <input
                        type="text"
                        className="sp-font-select"
                        placeholder={t('e.g. Arial (default)')}
                        value={settings.fontFamily}
                        onChange={(e) => update({ fontFamily: e.target.value })}
                    />
                </label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <span className="sp-section__hint">{t('Font size')}</span>
                    <input
                        type="text"
                        className="sp-font-select"
                        placeholder={t('e.g. 14px (default)')}
                        value={settings.fontSize}
                        onChange={(e) => update({ fontSize: e.target.value })}
                    />
                </label>
            </div>

            {/* Signature */}
            <h4 className="sp-section__title" style={{ fontSize: '1rem', marginTop: 20 }}>
                <HighlightMatch text={t('Signature')} query={searchQuery} />
            </h4>
            <p className="sp-section__hint">{t('HTML is supported. Added to new messages, replies and forwards.')}</p>
            <textarea
                className="sp-font-select"
                style={{ width: '100%', minHeight: 120, fontFamily: 'monospace', resize: 'vertical' }}
                placeholder={t('<p>Best regards,<br>Your Name</p>')}
                value={settings.signature}
                onChange={(e) => update({ signature: e.target.value })}
            />

            {/* Reply quote position */}
            <h4 className="sp-section__title" style={{ fontSize: '1rem', marginTop: 20 }}>
                <HighlightMatch text={t('When replying')} query={searchQuery} />
            </h4>
            <div className="sp-radio-group sp-radio-group--stacked">
                <label className="sp-radio-label">
                    <input type="radio" name="quotePosition" checked={settings.replyQuotePosition === 'top'} onChange={() => update({ replyQuotePosition: 'top' })} />
                    <HighlightMatch text={t('Type above the quoted text (top)')} query={searchQuery} />
                </label>
                <label className="sp-radio-label">
                    <input type="radio" name="quotePosition" checked={settings.replyQuotePosition === 'bottom'} onChange={() => update({ replyQuotePosition: 'bottom' })} />
                    <HighlightMatch text={t('Type below the quoted text (bottom)')} query={searchQuery} />
                </label>
            </div>
            <label className="sp-radio-label" style={{ marginTop: 12 }}>
                <input type="checkbox" checked={settings.autoCcSelf} onChange={(e) => update({ autoCcSelf: e.target.checked })} />
                <HighlightMatch text={t('Always Cc myself')} query={searchQuery} />
            </label>

            {/* Undo send + autosave */}
            <h4 className="sp-section__title" style={{ fontSize: '1rem', marginTop: 20 }}>
                <HighlightMatch text={t('Sending & drafts')} query={searchQuery} />
            </h4>
            <div className="sp-form-field" style={{ display: 'flex', gap: 24, flexWrap: 'wrap' }}>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <span className="sp-section__hint">{t('Undo send window (seconds, 0 = off)')}</span>
                    <input
                        type="number"
                        min={0}
                        max={60}
                        className="sp-font-select"
                        value={settings.undoSendSeconds}
                        onChange={(e) => update({ undoSendSeconds: e.target.value })}
                    />
                </label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <span className="sp-section__hint">{t('Auto-save drafts every (seconds, 0 = off)')}</span>
                    <input
                        type="number"
                        min={0}
                        max={600}
                        className="sp-font-select"
                        value={settings.autosaveSeconds}
                        onChange={(e) => update({ autosaveSeconds: e.target.value })}
                    />
                </label>
            </div>

            {message && (
                <div className={`sp-form-message sp-form-message--${message.type}`} style={{ marginTop: 16 }}>
                    {message.text}
                </div>
            )}
            <button type="button" className="sp-save-btn" style={{ marginTop: 20 }} onClick={() => void persist().catch((err) => console.warn('[SettingsPage] Settings action failed:', err))} disabled={saving || !dirty}>
                {saving ? t('Saving…') : t('Save')}
            </button>
        </div>
    )
}

/* ─── Notifications settings panel ──────────────────────────────── */
function NotificationSettings({ accountId, searchQuery = '' }) {
    const { t } = useTranslation()
    const [settings, setSettings] = useState(() => getNotificationSettings(accountId))
    const [vipInput, setVipInput] = useState('')
    const [saving, setSaving] = useState(false)
    const [message, setMessage] = useState(null)
    const baselineRef = useRef(null)

    useEffect(() => {
        const loaded = getNotificationSettings(accountId)
        baselineRef.current = loaded
        setSettings(loaded)
        setVipInput('')
        setMessage(null)
    }, [accountId])

    const settingsRef = useRef(settings)
    useLayoutEffect(() => {
        settingsRef.current = settings
    }, [settings])

    const update = (patch) => setSettings((prev) => ({ ...prev, ...patch }))

    const addVip = () => {
        const addr = vipInput.trim().toLowerCase()
        if (!addr) return
        setSettings((prev) => (
            prev.vipSenders.includes(addr)
                ? prev
                : { ...prev, vipSenders: [...prev.vipSenders, addr] }
        ))
        setVipInput('')
    }

    const removeVip = (addr) => {
        setSettings((prev) => ({ ...prev, vipSenders: prev.vipSenders.filter((a) => a !== addr) }))
    }

    const persist = useCallback(async () => {
        setSaving(true)
        setMessage(null)
        try {
            const saved = saveNotificationSettings(accountId, settingsRef.current)
            baselineRef.current = saved
            setSettings(saved)
            setMessage({ type: 'success', text: t('Notification preferences saved.') })
        } catch {
            setMessage({ type: 'error', text: t('Failed to save.') })
            throw new Error('save_failed')
        } finally {
            setSaving(false)
        }
    }, [t, accountId])

    const dirty = baselineRef.current != null
        && JSON.stringify(settings) !== JSON.stringify(baselineRef.current)

    useSettingsDraft('notification-settings', 'Notifications', {
        isDirty: dirty,
        save: persist,
        revert: () => {
            if (baselineRef.current != null) setSettings(baselineRef.current)
        },
    })

    const disabled = !settings.enabled

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Notifications')} query={searchQuery} /></h2>
            <p className="sp-section__desc">
                <HighlightMatch text={t('Control native desktop notifications for new mail and the app badge.')} query={searchQuery} />
            </p>

            <label className="sp-radio-label">
                <input type="checkbox" checked={settings.enabled} onChange={(e) => update({ enabled: e.target.checked })} />
                <HighlightMatch text={t('Enable desktop notifications')} query={searchQuery} />
            </label>

            {/* Sound + preview */}
            <h4 className="sp-section__title" style={{ fontSize: '1rem', marginTop: 20, opacity: disabled ? 0.5 : 1 }}>
                <HighlightMatch text={t('Alerts')} query={searchQuery} />
            </h4>
            <label className="sp-radio-label" style={{ opacity: disabled ? 0.5 : 1 }}>
                <input type="checkbox" disabled={disabled} checked={settings.soundMode === 'default'} onChange={(e) => update({ soundMode: e.target.checked ? 'default' : 'none' })} />
                <HighlightMatch text={t('Play a sound')} query={searchQuery} />
            </label>
            <label className="sp-radio-label" style={{ opacity: disabled ? 0.5 : 1 }}>
                <input type="checkbox" disabled={disabled} checked={settings.showPreview} onChange={(e) => update({ showPreview: e.target.checked })} />
                <HighlightMatch text={t('Show sender and subject in the notification')} query={searchQuery} />
            </label>

            {/* Do Not Disturb */}
            <h4 className="sp-section__title" style={{ fontSize: '1rem', marginTop: 20, opacity: disabled ? 0.5 : 1 }}>
                <HighlightMatch text={t('Do Not Disturb')} query={searchQuery} />
            </h4>
            <label className="sp-radio-label" style={{ opacity: disabled ? 0.5 : 1 }}>
                <input type="checkbox" disabled={disabled} checked={settings.dndEnabled} onChange={(e) => update({ dndEnabled: e.target.checked })} />
                <HighlightMatch text={t('Silence notifications during quiet hours')} query={searchQuery} />
            </label>
            <div className="sp-form-field" style={{ display: 'flex', gap: 24, flexWrap: 'wrap', opacity: (disabled || !settings.dndEnabled) ? 0.5 : 1 }}>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <span className="sp-section__hint">{t('From')}</span>
                    <input type="time" className="sp-font-select" disabled={disabled || !settings.dndEnabled} value={settings.quietStart} onChange={(e) => update({ quietStart: e.target.value })} />
                </label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <span className="sp-section__hint">{t('To')}</span>
                    <input type="time" className="sp-font-select" disabled={disabled || !settings.dndEnabled} value={settings.quietEnd} onChange={(e) => update({ quietEnd: e.target.value })} />
                </label>
            </div>

            {/* Sender filter */}
            <h4 className="sp-section__title" style={{ fontSize: '1rem', marginTop: 20, opacity: disabled ? 0.5 : 1 }}>
                <HighlightMatch text={t('Which senders')} query={searchQuery} />
            </h4>
            <div className="sp-radio-group sp-radio-group--stacked" style={{ opacity: disabled ? 0.5 : 1 }}>
                <label className="sp-radio-label">
                    <input type="radio" name="senderMode" disabled={disabled} checked={settings.senderMode === 'all'} onChange={() => update({ senderMode: 'all' })} />
                    <HighlightMatch text={t('Notify for all new mail')} query={searchQuery} />
                </label>
                <label className="sp-radio-label">
                    <input type="radio" name="senderMode" disabled={disabled} checked={settings.senderMode === 'vip'} onChange={() => update({ senderMode: 'vip' })} />
                    <HighlightMatch text={t('Only from VIP senders')} query={searchQuery} />
                </label>
            </div>
            {settings.senderMode === 'vip' && !disabled && (
                <div style={{ marginTop: 12 }}>
                    <div style={{ display: 'flex', gap: 8 }}>
                        <input
                            type="email"
                            className="sp-font-select"
                            style={{ flex: 1 }}
                            placeholder="name@example.com"
                            value={vipInput}
                            onChange={(e) => setVipInput(e.target.value)}
                            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addVip() } }}
                        />
                        <button type="button" className="sp-save-btn" onClick={addVip} disabled={!vipInput.trim()}>{t('Add')}</button>
                    </div>
                    {settings.vipSenders.length > 0 && (
                        <ul style={{ listStyle: 'none', padding: 0, margin: '12px 0 0', display: 'flex', flexDirection: 'column', gap: 6 }}>
                            {settings.vipSenders.map((addr) => (
                                <li key={addr} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                                    <span>{addr}</span>
                                    <button type="button" className="sp-save-btn" style={{ padding: '4px 10px' }} onClick={() => removeVip(addr)}>{t('Remove')}</button>
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
            )}

            {/* Badge */}
            <h4 className="sp-section__title" style={{ fontSize: '1rem', marginTop: 20 }}>
                <HighlightMatch text={t('App badge')} query={searchQuery} />
            </h4>
            <div className="sp-radio-group sp-radio-group--stacked">
                <label className="sp-radio-label">
                    <input type="radio" name="badgeMode" checked={settings.badgeMode === 'unread'} onChange={() => update({ badgeMode: 'unread' })} />
                    <HighlightMatch text={t('Show unread count')} query={searchQuery} />
                </label>
                <label className="sp-radio-label">
                    <input type="radio" name="badgeMode" checked={settings.badgeMode === 'total'} onChange={() => update({ badgeMode: 'total' })} />
                    <HighlightMatch text={t('Show total count')} query={searchQuery} />
                </label>
                <label className="sp-radio-label">
                    <input type="radio" name="badgeMode" checked={settings.badgeMode === 'off'} onChange={() => update({ badgeMode: 'off' })} />
                    <HighlightMatch text={t('Hide the badge')} query={searchQuery} />
                </label>
            </div>

            {message && (
                <div className={`sp-form-message sp-form-message--${message.type}`} style={{ marginTop: 16 }}>
                    {message.text}
                </div>
            )}
            <button type="button" className="sp-save-btn" style={{ marginTop: 20 }} onClick={() => void persist().catch((err) => console.warn('[SettingsPage] Settings action failed:', err))} disabled={saving || !dirty}>
                {saving ? t('Saving…') : t('Save')}
            </button>
        </div>
    )
}

/* ─── General / Behavior settings panel ────────────────────────── */
function GeneralBehaviorSettings({ searchQuery = '' }) {
    const { t } = useTranslation()
    const [settings, setSettings] = useState(() => getGeneralSettings())
    const [launchAtLogin, setLaunchAtLogin] = useState(false)
    const [launchLoading, setLaunchLoading] = useState(true)
    const [saving, setSaving] = useState(false)
    const [message, setMessage] = useState(null)
    const baselineRef = useRef(null)

    useEffect(() => {
        const loaded = getGeneralSettings()
        baselineRef.current = loaded
        setSettings(loaded)
        setMessage(null)

        getLaunchAtLogin().then(enabled => {
            setLaunchAtLogin(enabled)
            setLaunchLoading(false)
        }).catch(() => setLaunchLoading(false))
    }, [])

    const settingsRef = useRef(settings)
    useLayoutEffect(() => {
        settingsRef.current = settings
    }, [settings])

    const update = (patch) => setSettings((prev) => ({ ...prev, ...patch }))

    const handleLaunchToggle = async (enabled) => {
        setLaunchAtLogin(enabled)
        const success = await setLaunchAtLogin(enabled)
        if (!success) {
            setLaunchAtLogin(!enabled)
            setMessage({ type: 'error', text: t('Could not change launch at login setting.') })
        }
    }

    const persist = useCallback(async () => {
        setSaving(true)
        setMessage(null)
        try {
            const saved = saveGeneralSettings(null, settingsRef.current)
            baselineRef.current = saved
            setSettings(saved)
            setMessage({ type: 'success', text: t('General preferences saved.') })
        } catch {
            setMessage({ type: 'error', text: t('Failed to save.') })
            throw new Error('save_failed')
        } finally {
            setSaving(false)
        }
    }, [t])

    const dirty = baselineRef.current != null
        && JSON.stringify(settings) !== JSON.stringify(baselineRef.current)

    useSettingsDraft('general-behavior', 'Behavior & Startup', {
        isDirty: dirty,
        save: persist,
        revert: () => {
            if (baselineRef.current != null) setSettings(baselineRef.current)
        },
    })

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Behavior & Startup')} query={searchQuery} /></h2>
            <p className="sp-section__desc">
                <HighlightMatch text={t('Control how the application starts and closes.')} query={searchQuery} />
            </p>

            {/* Launch at login */}
            <div className="sp-toggle-row">
                <div className="sp-toggle-row__info">
                    <span className="sp-toggle-row__label"><HighlightMatch text={t('Launch at login')} query={searchQuery} /></span>
                    <span className="sp-toggle-row__sub"><HighlightMatch text={t('Start guvercin automatically when you log in')} query={searchQuery} /></span>
                </div>
                {launchLoading ? (
                    <div className="sp-spinner" style={{ width: 24, height: 24 }} />
                ) : (
                    <button
                        type="button"
                        role="switch"
                        aria-checked={launchAtLogin}
                        className={`sp-toggle ${launchAtLogin ? 'on' : ''}`}
                        onClick={() => void handleLaunchToggle(!launchAtLogin)}
                    >
                        <span className="sp-toggle__knob" />
                    </button>
                )}
            </div>

            <div className="sp-section-divider" style={{ margin: '20px 0' }} />

            {/* Close action */}
            <h4 className="sp-section__title" style={{ fontSize: '1rem', marginTop: 8 }}>
                <HighlightMatch text={t('When closing the window')} query={searchQuery} />
            </h4>
            <div className="sp-radio-group sp-radio-group--stacked">
                <label className="sp-radio-label">
                    <input type="radio" name="closeAction" checked={settings.closeAction === 'tray'} onChange={() => update({ closeAction: 'tray' })} />
                    <span>
                        <HighlightMatch text={t('Minimize to tray')} query={searchQuery} />
                        <div className="sp-section__hint">{t('App continues running in background')}</div>
                    </span>
                </label>
                <label className="sp-radio-label">
                    <input type="radio" name="closeAction" checked={settings.closeAction === 'quit'} onChange={() => update({ closeAction: 'quit' })} />
                    <span>
                        <HighlightMatch text={t('Quit the application')} query={searchQuery} />
                        <div className="sp-section__hint">{t('App completely closes')}</div>
                    </span>
                </label>
            </div>

            {message && (
                <div className={`sp-form-message sp-form-message--${message.type}`} style={{ marginTop: 16 }}>
                    {message.text}
                </div>
            )}
            <button type="button" className="sp-save-btn" style={{ marginTop: 20 }} onClick={() => void persist().catch((err) => console.warn('[SettingsPage] Settings action failed:', err))} disabled={saving || !dirty}>
                {saving ? t('Saving…') : t('Save')}
            </button>
        </div>
    )
}

/* ─── Language settings panel ──────────────────────────────────── */
function LanguageSettings({ searchQuery = '' }) {
    const { t } = useTranslation()
    const [language, setLanguage] = useState(() => localStorage.getItem('temp_language') || localStorage.getItem('language') || 'en')
    const [saving, setSaving] = useState(false)
    const [message, setMessage] = useState(null)
    const baselineRef = useRef(language)

    const persist = useCallback(async () => {
        setSaving(true)
        setMessage(null)
        try {
            localStorage.setItem('temp_language', language)
            localStorage.setItem('language', language)
            baselineRef.current = language
            setMessage({ type: 'success', text: t('Language preference saved. Reload to apply.') })
            setTimeout(() => window.location.reload(), 2000)
        } catch {
            setMessage({ type: 'error', text: t('Failed to save.') })
            throw new Error('save_failed')
        } finally {
            setSaving(false)
        }
    }, [t, language])

    const dirty = language !== baselineRef.current

    useSettingsDraft('language-settings', 'Language', {
        isDirty: dirty,
        save: persist,
        revert: () => {
            setLanguage(baselineRef.current)
        },
    })

    const languages = getAvailableLanguages()

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Language')} query={searchQuery} /></h2>
            <p className="sp-section__desc">
                <HighlightMatch text={t('Choose the language for the user interface.')} query={searchQuery} />
            </p>

            <div className="sp-form-field">
                <label htmlFor="sp-language-select"><HighlightMatch text={t('Interface language')} query={searchQuery} /></label>
                <select
                    id="sp-language-select"
                    className="sp-font-select"
                    value={language}
                    onChange={(e) => setLanguage(e.target.value)}
                >
                    {languages.map((lang) => (
                        <option key={lang.code} value={lang.code}>
                            {lang.label}
                        </option>
                    ))}
                </select>
                <p className="sp-section__hint">
                    <HighlightMatch text={t('The interface will reload after saving.')} query={searchQuery} />
                </p>
            </div>

            {message && (
                <div className={`sp-form-message sp-form-message--${message.type}`} style={{ marginTop: 16 }}>
                    {message.text}
                </div>
            )}
            <button type="button" className="sp-save-btn" style={{ marginTop: 20 }} onClick={() => void persist().catch((err) => console.warn('[SettingsPage] Settings action failed:', err))} disabled={saving || !dirty}>
                {saving ? t('Saving…') : t('Save')}
            </button>
        </div>
    )
}

/* ─── Auto-sync settings panel ────────────────────────────────── */
function SyncSettings({ searchQuery = '' }) {
    const { t } = useTranslation()
    const [settings, setSettings] = useState(() => getGeneralSettings())
    const [saving, setSaving] = useState(false)
    const [message, setMessage] = useState(null)
    const baselineRef = useRef(null)

    useEffect(() => {
        const loaded = getGeneralSettings()
        baselineRef.current = loaded
        setSettings(loaded)
        setMessage(null)
    }, [])

    const settingsRef = useRef(settings)
    useLayoutEffect(() => {
        settingsRef.current = settings
    }, [settings])

    const update = (patch) => setSettings((prev) => ({ ...prev, ...patch }))

    const persist = useCallback(async () => {
        setSaving(true)
        setMessage(null)
        try {
            const pending = settingsRef.current
            await applyMailSyncInterval(pending.autoSyncInterval)
            const saved = saveGeneralSettings(null, pending)
            baselineRef.current = saved
            setSettings(saved)
            setMessage({ type: 'success', text: t('Sync preferences saved.') })
        } catch {
            setMessage({ type: 'error', text: t('Failed to save.') })
            throw new Error('save_failed')
        } finally {
            setSaving(false)
        }
    }, [t])

    const dirty = baselineRef.current != null
        && JSON.stringify(settings) !== JSON.stringify(baselineRef.current)

    useSettingsDraft('sync-settings', 'Auto-sync', {
        isDirty: dirty,
        save: persist,
        revert: () => {
            if (baselineRef.current != null) setSettings(baselineRef.current)
        },
    })

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Auto-sync')} query={searchQuery} /></h2>
            <p className="sp-section__desc">
                <HighlightMatch text={t('Set the polling interval for background mail sync. Accounts that support push updates may sync sooner.')} query={searchQuery} />
            </p>

            <div className="sp-form-field">
                <label htmlFor="sp-sync-interval"><HighlightMatch text={t('Sync interval (minutes)')} query={searchQuery} /></label>
                <input
                    id="sp-sync-interval"
                    type="number"
                    min={0}
                    max={60}
                    className="sp-font-select"
                    style={{ maxWidth: 120 }}
                    value={settings.autoSyncInterval}
                    onChange={(e) => update({ autoSyncInterval: e.target.value })}
                />
                <p className="sp-section__hint">
                    {settings.autoSyncInterval === 0 ? (
                        <HighlightMatch text={t('Auto-sync is disabled.')} query={searchQuery} />
                    ) : (
                        <HighlightMatch text={`Mailboxes are polled every ${settings.autoSyncInterval} minutes.`} query={searchQuery} />
                    )}
                </p>
            </div>

            <label className="sp-radio-label" style={{ marginTop: 16 }}>
                <input type="checkbox" checked={settings.showSyncNotifications} onChange={(e) => update({ showSyncNotifications: e.target.checked })} />
                <span>
                    <HighlightMatch text={t('Show sync notifications')} query={searchQuery} />
                    <div className="sp-section__hint">
                        <HighlightMatch text={t('Get notified when a mailbox download starts or ends while the app is in the background.')} query={searchQuery} />
                    </div>
                </span>
            </label>

            {message && (
                <div className={`sp-form-message sp-form-message--${message.type}`} style={{ marginTop: 16 }}>
                    {message.text}
                </div>
            )}
            <button type="button" className="sp-save-btn" style={{ marginTop: 20 }} onClick={() => void persist().catch((err) => console.warn('[SettingsPage] Settings action failed:', err))} disabled={saving || !dirty}>
                {saving ? t('Saving…') : t('Save')}
            </button>
        </div>
    )
}

/* ─── Keyboard Shortcuts settings panel ────────────────────────── */
function ShortcutRow({ shortcut, searchQuery, recording, onRecordStart, onRecordKey, onRecordCancel, onToggle, onReset }) {
    const { t } = useTranslation()
    const conflictId = recording ? null : (shortcut.keys ? findConflict(shortcut.keys, shortcut.id) : null)

    return (
        <div className={`sp-shortcut-row ${shortcut.enabled ? '' : 'sp-shortcut-row--disabled'}`}>
            <label className="sp-shortcut-row__toggle" title={shortcut.enabled ? t('Enabled') : t('Disabled')}>
                <input
                    type="checkbox"
                    checked={shortcut.enabled}
                    onChange={(e) => onToggle(shortcut.id, e.target.checked)}
                />
            </label>
            <span className="sp-shortcut-row__label">
                <HighlightMatch text={t(shortcut.label)} query={searchQuery} />
                {conflictId && (
                    <span className="sp-shortcut-row__conflict" title={t('This combo is also bound to another enabled shortcut')}>
                        {t('⚠ conflict')}
                    </span>
                )}
            </span>
            <button
                type="button"
                className={`sp-shortcut-row__combo ${recording ? 'is-recording' : ''}`}
                onClick={() => onRecordStart(shortcut.id)}
                onKeyDown={(e) => recording && onRecordKey(e, shortcut.id)}
                onBlur={() => recording && onRecordCancel()}
            >
                {recording
                    ? t('Press keys…')
                    : (shortcut.keys ? <kbd className="sp-shortcut-kbd">{formatCombo(shortcut.keys)}</kbd> : <span className="sp-shortcut-row__unset">{t('Not set')}</span>)}
            </button>
            {shortcut.isCustom && (
                <button
                    type="button"
                    className="sp-shortcut-row__reset"
                    title={t('Reset to default')}
                    onClick={() => onReset(shortcut.id)}
                >
                    ↺
                </button>
            )}
        </div>
    )
}

function KeyboardShortcutsSettings({ searchQuery = '' }) {
    const { t } = useTranslation()
    const [shortcuts, setShortcuts] = useState(() => getShortcuts())
    const [recordingId, setRecordingId] = useState(null)

    const reload = useCallback(() => setShortcuts(getShortcuts()), [])

    const handleRecordStart = useCallback((id) => {
        setRecordingId((prev) => (prev === id ? null : id))
    }, [])

    const handleRecordKey = useCallback((e, id) => {
        e.preventDefault()
        e.stopPropagation()
        if (e.key === 'Escape') {
            setRecordingId(null)
            return
        }
        if (e.key === 'Backspace' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
            // Bare Backspace while recording clears the binding.
            setShortcut(id, { keys: null })
            setRecordingId(null)
            reload()
            return
        }
        const combo = comboFromEvent(e)
        if (!combo) return // still holding only modifiers — keep waiting
        setShortcut(id, { keys: combo })
        setRecordingId(null)
        reload()
    }, [reload])

    const handleToggle = useCallback((id, enabled) => {
        setShortcut(id, { enabled })
        reload()
    }, [reload])

    const handleReset = useCallback((id) => {
        resetShortcut(id)
        reload()
    }, [reload])

    const handleResetAll = useCallback(() => {
        resetAllShortcuts()
        setRecordingId(null)
        reload()
    }, [reload])

    const q = (searchQuery || '').trim().toLowerCase()

    const groups = SHORTCUT_CATEGORIES.map((cat) => ({
        ...cat,
        items: shortcuts.filter((s) => s.category === cat.id
            && (!q || s.label.toLowerCase().includes(q) || (s.keys || '').toLowerCase().includes(q))),
    })).filter((g) => g.items.length > 0)

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Keyboard Shortcuts')} query={searchQuery} /></h2>
            <p className="sp-section__desc">
                <HighlightMatch
                    text={t('Customize keyboard shortcuts for every action. Toggle a shortcut on or off, click its combo to record a new one, or reset it to the default. Enabled common shortcuts use conventional bindings out of the box.')}
                    query={searchQuery}
                />
            </p>

            <div className="sp-shortcut-list">
                {groups.map((group) => (
                    <div key={group.id} className="sp-shortcut-group">
                        <h4 className="sp-shortcut-group__title">
                            <HighlightMatch text={t(group.label)} query={searchQuery} />
                        </h4>
                        {group.items.map((shortcut) => (
                            <ShortcutRow
                                key={shortcut.id}
                                shortcut={shortcut}
                                searchQuery={searchQuery}
                                recording={recordingId === shortcut.id}
                                onRecordStart={handleRecordStart}
                                onRecordKey={handleRecordKey}
                                onRecordCancel={() => setRecordingId(null)}
                                onToggle={handleToggle}
                                onReset={handleReset}
                            />
                        ))}
                    </div>
                ))}
                {groups.length === 0 && (
                    <p className="sp-section__hint">{t('No shortcuts match your search.')}</p>
                )}
            </div>

            <p className="sp-section__hint" style={{ marginTop: 16 }}>
                {t('While recording, press Esc to cancel or Backspace to clear the binding.')}
            </p>

            <button
                type="button"
                className="sp-ghost-btn"
                style={{ marginTop: 16 }}
                onClick={handleResetAll}
            >
                {t('Reset all to defaults')}
            </button>
        </div>
    )
}

/* ─── Remote Images settings panel ─────────────────────────────── */
function RemoteImagesSettings({ accountId, searchQuery = '' }) {
    const { t } = useTranslation()
    const [settings, setSettings] = useState(() => getUIPreferences(accountId))
    const [saving, setSaving] = useState(false)
    const [message, setMessage] = useState(null)
    const baselineRef = useRef(null)

    useEffect(() => {
        const loaded = getUIPreferences(accountId)
        baselineRef.current = loaded
        setSettings(loaded)
        setMessage(null)
    }, [accountId])

    const settingsRef = useRef(settings)
    useLayoutEffect(() => {
        settingsRef.current = settings
    }, [settings])

    const update = (patch) => setSettings((prev) => ({ ...prev, ...patch }))

    const persist = useCallback(async () => {
        setSaving(true)
        setMessage(null)
        try {
            const saved = saveUIPreferences(accountId, settingsRef.current)
            baselineRef.current = saved
            setSettings(saved)
            setMessage({ type: 'success', text: t('Remote image preferences saved.') })
        } catch {
            setMessage({ type: 'error', text: t('Failed to save.') })
            throw new Error('save_failed')
        } finally {
            setSaving(false)
        }
    }, [t, accountId])

    const dirty = baselineRef.current != null
        && JSON.stringify(settings) !== JSON.stringify(baselineRef.current)

    useSettingsDraft('remote-images', 'Remote Images', {
        isDirty: dirty,
        save: persist,
        revert: () => {
            if (baselineRef.current != null) setSettings(baselineRef.current)
        },
    })

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Remote Images')} query={searchQuery} /></h2>
            <p className="sp-section__desc">
                <HighlightMatch text={t('Control how external images in emails are handled for privacy and security.')} query={searchQuery} />
            </p>

            <div className="sp-radio-group sp-radio-group--stacked">
                <label className="sp-radio-label">
                    <input type="radio" name="remoteImageMode" checked={settings.remoteImageMode === 'auto'} onChange={() => update({ remoteImageMode: 'auto' })} />
                    <span>
                        <HighlightMatch text={t('Always load remote images')} query={searchQuery} />
                        <div className="sp-section__hint">{t('Images load automatically (less private)')}</div>
                    </span>
                </label>
                <label className="sp-radio-label">
                    <input type="radio" name="remoteImageMode" checked={settings.remoteImageMode === 'block'} onChange={() => update({ remoteImageMode: 'block' })} />
                    <span>
                        <HighlightMatch text={t('Block all remote images')} query={searchQuery} />
                        <div className="sp-section__hint">{t('Protects privacy, may affect email appearance')}</div>
                    </span>
                </label>
                <label className="sp-radio-label">
                    <input type="radio" name="remoteImageMode" checked={settings.remoteImageMode === 'prompt'} onChange={() => update({ remoteImageMode: 'prompt' })} />
                    <span>
                        <HighlightMatch text={t('Ask for each email')} query={searchQuery} />
                        <div className="sp-section__hint">{t('You decide for each message')}</div>
                    </span>
                </label>
            </div>

            {message && (
                <div className={`sp-form-message sp-form-message--${message.type}`} style={{ marginTop: 16 }}>
                    {message.text}
                </div>
            )}
            <button type="button" className="sp-save-btn" style={{ marginTop: 20 }} onClick={() => void persist().catch((err) => console.warn('[SettingsPage] Settings action failed:', err))} disabled={saving || !dirty}>
                {saving ? t('Saving…') : t('Save')}
            </button>
        </div>
    )
}

function MailReadingSettings({ searchQuery }) {
    const { t } = useTranslation()
    const settings = useMailReadingSettings()
    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Message Reading')} query={searchQuery} /></h2>
            <p className="sp-section__desc">{t('These choices apply to all accounts and message windows.')}</p>
            <MailReadingControls settings={settings} />
        </div>
    )
}

function SpamFilterSettings({ accountId, searchQuery }) {
    const { t } = useTranslation()
    const [saved, setSaved] = useState(null)
    const [enabled, setEnabled] = useState(false)
    const [saving, setSaving] = useState(false)
    const [error, setError] = useState('')
    const endpoint = `/api/offline/${accountId}/spam-settings`

    useEffect(() => {
        if (!accountId) return
        const controller = new AbortController()
        apiFetch(endpoint, { signal: controller.signal })
            .then((response) => {
                if (!response.ok) throw new Error()
                return response.json()
            })
            .then((data) => {
                setSaved(data.enabled)
                setEnabled(data.enabled)
            })
            .catch(() => {
                if (!controller.signal.aborted) setError(t('Could not load spam settings.'))
            })
        return () => controller.abort()
    }, [t, accountId, endpoint])

    const persist = async () => {
        setSaving(true)
        setError('')
        try {
            const response = await apiFetch(endpoint, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled }),
            })
            if (!response.ok) throw new Error()
            const data = await response.json()
            setSaved(data.enabled)
            setEnabled(data.enabled)
        } catch (error) {
            setError(t('Could not update spam settings.'))
            throw error
        } finally {
            setSaving(false)
        }
    }

    const dirty = saved !== null && enabled !== saved
    useSettingsDraft('spam-filter', 'Spam Filter', {
        isDirty: dirty,
        save: persist,
        revert: () => setEnabled(saved),
    })

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Spam Filter')} query={searchQuery} /></h2>
            <p className="sp-section__desc">{t('Apply the trained spam filter to incoming mail for this account.')}</p>
            <label className="sp-radio-label">
                <input type="checkbox" checked={enabled} disabled={saved === null || saving}
                    onChange={(event) => setEnabled(event.target.checked)} />
                <span>{t('Automatically move suspected spam')}</span>
            </label>
            {!accountId && <p role="status">{t('Select an account to change its spam settings.')}</p>}
            {accountId && saved === null && !error && <p role="status">{t('Loading…')}</p>}
            {error && <p className="sp-form-message sp-form-message--error" role="alert">{t(error)}</p>}
            <button type="button" className="sp-save-btn" style={{ marginTop: 20 }} disabled={saving || !dirty}
                onClick={() => void persist().catch((err) => console.warn('[SettingsPage] Settings action failed:', err))}>{saving ? t('Saving…') : t('Save')}</button>
        </div>
    )
}

/* ─── Mark as Read settings panel ───────────────────────────────── */
function ReadBehaviorSettings({ accountId, searchQuery = '' }) {
    const { t } = useTranslation()
    const [settings, setSettings] = useState(() => getUIPreferences(accountId))
    const [saving, setSaving] = useState(false)
    const [message, setMessage] = useState(null)
    const baselineRef = useRef(null)

    useEffect(() => {
        const loaded = getUIPreferences(accountId)
        baselineRef.current = loaded
        setSettings(loaded)
        setMessage(null)
    }, [accountId])

    const settingsRef = useRef(settings)
    useLayoutEffect(() => {
        settingsRef.current = settings
    }, [settings])

    const update = (patch) => setSettings((prev) => ({ ...prev, ...patch }))

    const persist = useCallback(async () => {
        setSaving(true)
        setMessage(null)
        try {
            const saved = saveUIPreferences(accountId, settingsRef.current)
            baselineRef.current = saved
            setSettings(saved)
            setMessage({ type: 'success', text: t('Read behavior preferences saved.') })
        } catch {
            setMessage({ type: 'error', text: t('Failed to save.') })
            throw new Error('save_failed')
        } finally {
            setSaving(false)
        }
    }, [t, accountId])

    const dirty = baselineRef.current != null
        && JSON.stringify(settings) !== JSON.stringify(baselineRef.current)

    useSettingsDraft('read-behavior', 'Mark as Read', {
        isDirty: dirty,
        save: persist,
        revert: () => {
            if (baselineRef.current != null) setSettings(baselineRef.current)
        },
    })

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Mark as Read')} query={searchQuery} /></h2>
            <p className="sp-section__desc">
                <HighlightMatch text={t('Control when emails are automatically marked as read.')} query={searchQuery} />
            </p>

            <div className="sp-form-field">
                <label htmlFor="sp-read-delay"><HighlightMatch text={t('Mark as read after opening (seconds)')} query={searchQuery} /></label>
                <input
                    id="sp-read-delay"
                    type="number"
                    min={0}
                    max={30}
                    className="sp-font-select"
                    style={{ maxWidth: 120 }}
                    value={settings.markAsReadDelaySeconds}
                    onChange={(e) => update({ markAsReadDelaySeconds: e.target.value })}
                />
                <p className="sp-section__hint">
                    {settings.markAsReadDelaySeconds === 0 ? (
                        <HighlightMatch text={t('Emails are marked read immediately when opened.')} query={searchQuery} />
                    ) : (
                        <HighlightMatch text={`Emails are marked read after ${settings.markAsReadDelaySeconds} seconds.`} query={searchQuery} />
                    )}
                </p>
            </div>

            {message && (
                <div className={`sp-form-message sp-form-message--${message.type}`} style={{ marginTop: 16 }}>
                    {message.text}
                </div>
            )}
            <button type="button" className="sp-save-btn" style={{ marginTop: 20 }} onClick={() => void persist().catch((err) => console.warn('[SettingsPage] Settings action failed:', err))} disabled={saving || !dirty}>
                {saving ? t('Saving…') : t('Save')}
            </button>
        </div>
    )
}

/* ─── List Display settings panel ──────────────────────────────── */
function ListDisplaySettings({ accountId, searchQuery = '' }) {
    const { t } = useTranslation()
    const [settings, setSettings] = useState(() => getUIPreferences(accountId))
    const [saving, setSaving] = useState(false)
    const [message, setMessage] = useState(null)
    const baselineRef = useRef(null)

    useEffect(() => {
        const loaded = getUIPreferences(accountId)
        baselineRef.current = loaded
        setSettings(loaded)
        setMessage(null)
    }, [accountId])

    const settingsRef = useRef(settings)
    useLayoutEffect(() => {
        settingsRef.current = settings
    }, [settings])

    const update = (patch) => setSettings((prev) => ({ ...prev, ...patch }))

    const persist = useCallback(async () => {
        setSaving(true)
        setMessage(null)
        try {
            const saved = saveUIPreferences(accountId, settingsRef.current)
            baselineRef.current = saved
            setSettings(saved)
            setMessage({ type: 'success', text: t('List display preferences saved.') })
        } catch {
            setMessage({ type: 'error', text: t('Failed to save.') })
            throw new Error('save_failed')
        } finally {
            setSaving(false)
        }
    }, [t, accountId])

    const dirty = baselineRef.current != null
        && JSON.stringify(settings) !== JSON.stringify(baselineRef.current)

    useSettingsDraft('list-display', 'Message List & Preview', {
        isDirty: dirty,
        save: persist,
        revert: () => {
            if (baselineRef.current != null) setSettings(baselineRef.current)
        },
    })

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Message List & Preview')} query={searchQuery} /></h2>
            <p className="sp-section__desc">
                <HighlightMatch text={t('Customize how the message list and preview panel appear.')} query={searchQuery} />
            </p>

            <h4 className="sp-section__title" style={{ fontSize: '1rem', marginTop: 8 }}>
                <HighlightMatch text={t('Message list density')} query={searchQuery} />
            </h4>
            <div className="sp-radio-group sp-radio-group--stacked">
                <label className="sp-radio-label">
                    <input type="radio" name="listDensity" checked={settings.messageListDensity === 'normal'} onChange={() => update({ messageListDensity: 'normal' })} />
                    <span>
                        <HighlightMatch text={t('Normal')} query={searchQuery} />
                        <div className="sp-section__hint">{t('More comfortable spacing')}</div>
                    </span>
                </label>
                <label className="sp-radio-label">
                    <input type="radio" name="listDensity" checked={settings.messageListDensity === 'compact'} onChange={() => update({ messageListDensity: 'compact' })} />
                    <span>
                        <HighlightMatch text={t('Compact')} query={searchQuery} />
                        <div className="sp-section__hint">{t('More messages visible at once')}</div>
                    </span>
                </label>
            </div>

            <h4 className="sp-section__title" style={{ fontSize: '1rem', marginTop: 20 }}>
                <HighlightMatch text={t('Preview panel position')} query={searchQuery} />
            </h4>
            <div className="sp-radio-group sp-radio-group--stacked">
                <label className="sp-radio-label">
                    <input type="radio" name="previewPos" checked={settings.previewPanelPosition === 'right'} onChange={() => update({ previewPanelPosition: 'right' })} />
                    <span>
                        <HighlightMatch text={t('On the right')} query={searchQuery} />
                        <div className="sp-section__hint">{t('Wide layout, list on left')}</div>
                    </span>
                </label>
                <label className="sp-radio-label">
                    <input type="radio" name="previewPos" checked={settings.previewPanelPosition === 'bottom'} onChange={() => update({ previewPanelPosition: 'bottom' })} />
                    <span>
                        <HighlightMatch text={t('At the bottom')} query={searchQuery} />
                        <div className="sp-section__hint">{t('Tall layout, list on top')}</div>
                    </span>
                </label>
            </div>

            {message && (
                <div className={`sp-form-message sp-form-message--${message.type}`} style={{ marginTop: 16 }}>
                    {message.text}
                </div>
            )}
            <button type="button" className="sp-save-btn" style={{ marginTop: 20 }} onClick={() => void persist().catch((err) => console.warn('[SettingsPage] Settings action failed:', err))} disabled={saving || !dirty}>
                {saving ? t('Saving…') : t('Save')}
            </button>
        </div>
    )
}

/* ─── Thread View settings panel ───────────────────────────────── */
function ThreadViewSettings({ accountId, searchQuery = '' }) {
    const { t } = useTranslation()
    const [settings, setSettings] = useState(() => getUIPreferences(accountId))
    const [saving, setSaving] = useState(false)
    const [message, setMessage] = useState(null)
    const baselineRef = useRef(null)

    useEffect(() => {
        const loaded = getUIPreferences(accountId)
        baselineRef.current = loaded
        setSettings(loaded)
        setMessage(null)
    }, [accountId])

    const settingsRef = useRef(settings)
    useLayoutEffect(() => {
        settingsRef.current = settings
    }, [settings])

    const update = (patch) => setSettings((prev) => ({ ...prev, ...patch }))

    const persist = useCallback(async () => {
        setSaving(true)
        setMessage(null)
        try {
            const saved = saveUIPreferences(accountId, settingsRef.current)
            baselineRef.current = saved
            setSettings(saved)
            setMessage({ type: 'success', text: t('Conversation view preference saved.') })
        } catch {
            setMessage({ type: 'error', text: t('Failed to save.') })
            throw new Error('save_failed')
        } finally {
            setSaving(false)
        }
    }, [t, accountId])

    const dirty = baselineRef.current != null
        && JSON.stringify(settings) !== JSON.stringify(baselineRef.current)

    useSettingsDraft('thread-view', 'Conversation View', {
        isDirty: dirty,
        save: persist,
        revert: () => {
            if (baselineRef.current != null) setSettings(baselineRef.current)
        },
    })

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Conversation View')} query={searchQuery} /></h2>
            <p className="sp-section__desc">
                <HighlightMatch text={t('Group related messages into conversations to see the full discussion thread.')} query={searchQuery} />
            </p>

            <label className="sp-radio-label">
                <input type="checkbox" checked={settings.threadViewEnabled} onChange={(e) => update({ threadViewEnabled: e.target.checked })} />
                <span>
                    <HighlightMatch text={t('Enable conversation view')} query={searchQuery} />
                    <div className="sp-section__hint">{t('Messages with the same subject are grouped together')}</div>
                </span>
            </label>

            {message && (
                <div className={`sp-form-message sp-form-message--${message.type}`} style={{ marginTop: 16 }}>
                    {message.text}
                </div>
            )}
            <button type="button" className="sp-save-btn" style={{ marginTop: 20 }} onClick={() => void persist().catch((err) => console.warn('[SettingsPage] Settings action failed:', err))} disabled={saving || !dirty}>
                {saving ? t('Saving…') : t('Save')}
            </button>
        </div>
    )
}

function AccountsSettings({ accountId, searchQuery = '' }) {
    const { t } = useTranslation()
    const navigate = useNavigate()
    const [accounts, setAccounts] = useState([])
    const [loading, setLoading] = useState(true)
    const [error, setError] = useState('')
    const [deleteCandidate, setDeleteCandidate] = useState(null)
    const [deletePassword, setDeletePassword] = useState('')
    const [deleteError, setDeleteError] = useState('')
    const [isDeleting, setIsDeleting] = useState(false)
    const deleteModalRef = useRef(null)

    const load = useCallback(async () => {
        setLoading(true)
        setError('')
        try {
            const res = await apiFetch('/api/auth/accounts')
            if (!res.ok) throw new Error('Failed to fetch accounts')
            const data = await res.json()
            setAccounts(Array.isArray(data.accounts) ? data.accounts : [])
        } catch {
            setError(t('Unable to load accounts. Please try again.'))
        } finally {
            setLoading(false)
        }
    }, [t])

    useEffect(() => { load() }, [load])

    const currentId = accountId != null ? Number(accountId) : null
    const isCurrent = (a) => currentId != null && Number(a.account_id) === currentId
    const isGmail = (a) => String(a.provider_type || '').toLowerCase() === 'gmail'

    const handleSwitch = (a) => {
        if (isCurrent(a)) return
        hydrateAccountSession(a)
        navigate('/dashboard', { replace: true })
    }
    const handleAdd = () => navigate('/login')
    const handleLogout = () => {
        clearAccountSession()
        navigate('/account-select', { replace: true })
    }

    const openDelete = (a) => {
        setDeleteCandidate(a)
        setDeletePassword('')
        setDeleteError('')
    }
    const closeDelete = () => {
        setDeleteCandidate(null)
        setDeletePassword('')
        setDeleteError('')
    }

    useNestedFocusTrap(deleteModalRef, Boolean(deleteCandidate), () => {
        if (!isDeleting) closeDelete()
    })

    const confirmDelete = async (e) => {
        e.preventDefault()
        if (!deleteCandidate) return
        setIsDeleting(true)
        setDeleteError('')
        try {
            const res = await apiFetch(`/api/account/${deleteCandidate.account_id}`, {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password: deletePassword }),
            })
            const data = await res.json().catch(() => ({}))
            if (!res.ok) throw new Error(data.message || data.error || t('Failed to delete account'))
            const wasCurrent = isCurrent(deleteCandidate)
            clearAccountData(deleteCandidate.account_id)
            closeDelete()
            if (wasCurrent) {
                clearAccountSession()
                navigate('/account-select', { replace: true })
                return
            }
            await load()
        } catch (err) {
            let msg = err?.message || t('An error occurred.')
            if (msg.includes('Incorrect password')) msg = t('Incorrect password')
            setDeleteError(msg)
        } finally {
            setIsDeleting(false)
        }
    }

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Accounts')} query={searchQuery} /></h2>
            <p className="sp-section__desc">
                {t('Manage the mail accounts registered in guvercin — switch between them, sign out, add another, or remove an account and its local data.')}
            </p>

            {loading ? (
                <div className="sp-loading-row"><div className="sp-spinner" /></div>
            ) : error ? (
                <div className="sp-form-message sp-form-message--error">
                    {error}{' '}
                    <button type="button" className="sp-ghost-btn" onClick={load}>{t('Try again')}</button>
                </div>
            ) : accounts.length === 0 ? (
                <p className="sp-section__desc">{t('No accounts found.')}</p>
            ) : (
                <div className="sp-accounts-list">
                    {accounts.map((a) => (
                        <div key={a.account_id} className={`sp-account-row${isCurrent(a) ? ' sp-account-row--current' : ''}`}>
                            <button
                                type="button"
                                className="sp-account-main"
                                onClick={() => handleSwitch(a)}
                                disabled={isCurrent(a)}
                                title={isCurrent(a) ? t('Current account') : t('Switch to this account')}
                            >
                                <span className="sp-account-name">{a.display_name || a.email_address}</span>
                                <span className="sp-account-email">{a.email_address}</span>
                                <span className="sp-account-meta">
                                    <span className="sp-badge">{isGmail(a) ? 'Gmail' : 'IMAP'}</span>
                                    {isCurrent(a) && <span className="sp-badge sp-badge--recommended">{t('Current')}</span>}
                                </span>
                            </button>
                            <button
                                type="button"
                                className="sp-ghost-btn sp-account-delete gv-danger-outline"
                                onClick={() => openDelete(a)}
                                aria-label={`${t('Delete account')}: ${a.email_address}`}
                            >
                                {t('Delete')}
                            </button>
                        </div>
                    ))}
                </div>
            )}

            <div className="sp-accounts-actions">
                <button type="button" className="sp-save-btn" onClick={handleAdd}>{t('Add account')}</button>
                <button type="button" className="sp-ghost-btn" onClick={handleLogout}>{t('Log out')}</button>
            </div>

            {deleteCandidate && (
                <div className="sp-account-modal-overlay" onClick={() => !isDeleting && closeDelete()}>
                    <form
                        ref={deleteModalRef}
                        role="dialog"
                        aria-modal="true"
                        aria-labelledby="sp-delete-account-title"
                        aria-describedby="sp-delete-account-desc"
                        className="sp-confirm-box sp-confirm-box--warn sp-account-modal"
                        onClick={(e) => e.stopPropagation()}
                        onSubmit={confirmDelete}
                    >
                        <div className="sp-confirm-box__body">
                            <h3 id="sp-delete-account-title" className="sp-confirm-box__title">{t('Delete account')}</h3>
                            <p id="sp-delete-account-desc" className="sp-confirm-box__desc">
                                {t('This permanently erases all local data for {{email}} from this computer. This action cannot be undone.', { email: deleteCandidate.email_address })}
                            </p>
                            {!isGmail(deleteCandidate) && (
                                <div className="sp-form-field" style={{ marginTop: 8 }}>
                                    <label htmlFor="sp-del-pwd">{t('Enter the account password to confirm:')}</label>
                                    <input
                                        id="sp-del-pwd"
                                        type="password"
                                        value={deletePassword}
                                        onChange={(e) => setDeletePassword(e.target.value)}
                                        autoFocus
                                        required
                                    />
                                </div>
                            )}
                            {deleteError && (
                                <div className="sp-form-message sp-form-message--error" role="alert">{deleteError}</div>
                            )}
                        </div>
                        <div className="sp-confirm-box__actions">
                            <button type="button" className="sp-ghost-btn" onClick={closeDelete} disabled={isDeleting}>
                                {t('Cancel')}
                            </button>
                            <button type="submit" className="sp-confirm-btn sp-confirm-btn--danger" disabled={isDeleting}>
                                {isDeleting ? t('Deleting…') : t('Delete account')}
                            </button>
                        </div>
                    </form>
                </div>
            )}
        </div>
    )
}

/**
 * Advanced → Uninstall.
 *
 * Removing the app and erasing the user's local data are two different
 * decisions, so this asks explicitly instead of assuming: keeping the data
 * means a reinstall picks up the existing accounts and cached mail.
 */
function UninstallSettings({ searchQuery = '' }) {
    const { t } = useTranslation()
    const [showConfirm, setShowConfirm] = useState(false)
    const [deleteData, setDeleteData] = useState(false)
    const [busy, setBusy] = useState(false)
    const [dataPaths, setDataPaths] = useState([])
    const [appPath, setAppPath] = useState('')
    const [error, setError] = useState('')
    // What is left for the user to do when the app cannot remove itself: a
    // package-managed Linux install has to go through the package manager.
    const [remainingStep, setRemainingStep] = useState(null)
    const uninstallModalRef = useRef(null)

    useNestedFocusTrap(uninstallModalRef, showConfirm, () => {
        if (!busy) setShowConfirm(false)
    })

    const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

    const openConfirm = useCallback(async () => {
        setError('')
        setRemainingStep(null)
        setDeleteData(false)
        setShowConfirm(true)
        if (!isTauri) return
        try {
            const [paths, location] = await Promise.all([
                invoke('list_user_data_paths'),
                invoke('installed_app_location'),
            ])
            setDataPaths(Array.isArray(paths) ? paths : [])
            setAppPath(typeof location === 'string' ? location : '')
        } catch {
            setDataPaths([])
            setAppPath('')
        }
    }, [isTauri])

    const confirmUninstall = useCallback(async () => {
        setBusy(true)
        setError('')
        setRemainingStep(null)
        try {
            const outcome = await invoke('uninstall_app', { deleteData })
            // When `removed` is true the app quits on its own a moment later.
            if (outcome && outcome.removed === false) {
                setRemainingStep({
                    message: outcome.message || '',
                    command: outcome.command || '',
                })
                setBusy(false)
            }
        } catch (err) {
            setError(err?.message || String(err))
            setBusy(false)
        }
    }, [deleteData])

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Uninstall')} query={searchQuery} /></h2>
            <p className="sp-section__desc">
                <HighlightMatch
                    text={t('Removes guvercin from this computer. You choose separately whether your local data — accounts, cached mail and settings — is erased or kept for a future reinstall.')}
                    query={searchQuery}
                />
            </p>

            <div className="sp-accounts-actions">
                <button
                    type="button"
                    className="sp-confirm-btn sp-confirm-btn--danger"
                    onClick={openConfirm}
                    disabled={busy || !isTauri}
                >
                    {busy ? t('Uninstalling…') : t('Uninstall guvercin')}
                </button>
            </div>
            {!isTauri && (
                <p className="sp-section__desc">{t('Uninstalling is only available in the desktop app.')}</p>
            )}

            {showConfirm && (
                <div className="sp-account-modal-overlay" onClick={() => !busy && setShowConfirm(false)}>
                    <div
                        ref={uninstallModalRef}
                        role="dialog"
                        aria-modal="true"
                        aria-labelledby="sp-uninstall-title"
                        className="sp-confirm-box sp-confirm-box--warn sp-account-modal"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="sp-confirm-box__body">
                            <h3 id="sp-uninstall-title" className="sp-confirm-box__title">{t('Uninstall guvercin')}</h3>
                            <p className="sp-confirm-box__desc">
                                {t('The application will be removed from this computer and guvercin will close.')}
                            </p>

                            <label className="sp-radio-label" style={{ marginTop: 12 }}>
                                <input
                                    type="checkbox"
                                    checked={deleteData}
                                    onChange={(e) => setDeleteData(e.target.checked)}
                                />
                                {t('Also delete all my local data (accounts, cached mail, settings)')}
                            </label>
                            <p className="sp-section__desc" style={{ marginTop: 8 }}>
                                {deleteData
                                    ? t('Your local data will be permanently erased. This cannot be undone.')
                                    : t('Your local data stays on this computer, so reinstalling restores your accounts and cached mail.')}
                            </p>

                            {deleteData && dataPaths.length > 0 && (
                                <ul className="sp-section__desc" style={{ marginTop: 8, marginLeft: 18 }}>
                                    {dataPaths.map((p) => <li key={p}><code>{p}</code></li>)}
                                </ul>
                            )}

                            {appPath && (
                                <p className="sp-section__desc" style={{ marginTop: 8 }}>
                                    {t('Installed at')} <code>{appPath}</code>
                                </p>
                            )}

                            {remainingStep && (
                                <div className="sp-form-message" style={{ marginTop: 12 }}>
                                    <p>{remainingStep.message}</p>
                                    {remainingStep.command && (
                                        <p style={{ marginTop: 8 }}>
                                            <code>{remainingStep.command}</code>
                                        </p>
                                    )}
                                </div>
                            )}

                            {error && <div className="sp-form-message sp-form-message--error">{error}</div>}
                        </div>
                        <div className="sp-confirm-box__actions">
                            <button
                                type="button"
                                className="sp-ghost-btn"
                                onClick={() => setShowConfirm(false)}
                                disabled={busy}
                            >
                                {t('Cancel')}
                            </button>
                            <button
                                type="button"
                                className="sp-confirm-btn sp-confirm-btn--danger"
                                onClick={confirmUninstall}
                                disabled={busy}
                            >
                                {busy ? t('Uninstalling…') : deleteData ? t('Uninstall and delete data') : t('Uninstall, keep data')}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    )
}

function renderContent(selection, accountId, onClose, onRefreshAccount, searchQuery = '', appearance) {
    if (!selection) return null

    const parentCat = CATEGORIES.find((c) => c.id === selection)
    if (parentCat) {
        return parentCat.children.map((child, idx) => (
            <React.Fragment key={child.id}>
                {renderSinglePanel(child.id, accountId, onClose, onRefreshAccount, searchQuery, appearance)}
                {idx < parentCat.children.length - 1 && <div className="sp-section-divider" />}
            </React.Fragment>
        ))
    }

    return renderSinglePanel(selection, accountId, onClose, onRefreshAccount, searchQuery, appearance)
}

function RulesSettings({ accountId }) {
    const { t } = useTranslation()
    return (
        <section className="sp-section">
            {accountId ? <RulesEditor accountId={accountId} /> : (
                <>
                    <h2 className="sp-section__title">{t('Rules')}</h2>
                    <p>{t('Select an account to manage its rules.')}</p>
                </>
            )}
        </section>
    )
}

function LocalAiSettings({ searchQuery }) {
    const { t } = useTranslation()
    const { enabled, endpoint_url, provider, model } = useLocalAiPreferences()
    const id = useId()
    const [catalog, setCatalog] = useState(null)
    const [pending, setPending] = useState(false)
    const [error, setError] = useState('')
    const requestRef = useRef(null)
    useEffect(() => () => requestRef.current?.abort(), [])

    const update = (changes) => {
        setError('')
        try {
            saveLocalAiPreferences(changes)
            return true
        } catch {
            setError('save_failed')
            return false
        }
    }

    const changeConnection = (changes) => {
        requestRef.current?.abort()
        setPending(false)
        setCatalog(null)
        update(changes)
    }

    const loadModels = async () => {
        const request = new AbortController()
        requestRef.current?.abort()
        requestRef.current = request
        setPending(true)
        setError('')
        try {
            const models = await loadLocalAiModels({ signal: request.signal })
            const current = getLocalAiPreferences()
            if (request.signal.aborted || !current.enabled || current.endpoint_url !== endpoint_url || current.provider !== provider) return
            if (current.model && !models.includes(current.model)) update({ model: '' })
            setCatalog({ endpoint_url, provider, models })
        } catch (failure) {
            if (!request.signal.aborted) setError(failure.code || 'server_error')
        } finally {
            if (!request.signal.aborted) setPending(false)
        }
    }

    const models = catalog?.endpoint_url === endpoint_url && catalog.provider === provider
        ? catalog.models
        : null
    const options = models || (model ? [model] : [])

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Local AI (Ollama — Offline Only)')} query={searchQuery} /></h2>
            <p className="sp-section__desc">{t('Guvercin sends email text only to the local server you configure. Choose a model that runs on this device.')}</p>
            <div className="sp-toggle-row">
                <div className="sp-toggle-row__info">
                    <span id={`${id}-enabled`} className="sp-toggle-row__label">{t('Enable Local AI')}</span>
                </div>
                <button type="button" role="switch" aria-checked={enabled} aria-labelledby={`${id}-enabled`}
                    className={`sp-toggle ${enabled ? 'on' : ''}`} onClick={() => changeConnection({ enabled: !enabled })}>
                    <span className="sp-toggle__knob" />
                </button>
            </div>
            <div className="sp-form-field">
                <label htmlFor={`${id}-endpoint`}>{t('Endpoint URL')}</label>
                <input id={`${id}-endpoint`} className="sp-input" type="url" spellCheck={false}
                    disabled={!enabled} value={endpoint_url} onChange={(event) => changeConnection({ endpoint_url: event.target.value })} />
            </div>
            <div className="sp-form-field">
                <label htmlFor={`${id}-provider`}>{t('Provider')}</label>
                <select id={`${id}-provider`} disabled={!enabled} value={provider} onChange={(event) => changeConnection({ provider: event.target.value })}>
                    <option value="ollama">{t('Ollama')}</option>
                    <option value="openai_compat">{t('OpenAI-compatible')}</option>
                </select>
            </div>
            <div className="sp-form-field">
                <button type="button" className="sp-btn sp-btn-primary" disabled={!enabled || pending || !endpoint_url.trim()} onClick={() => void loadModels()}>
                    {pending ? t('Loading models…') : t('Test & Load Models')}
                </button>
                {models?.length === 0 && <p role="status">{t('The local server returned no models.')}</p>}
                <LocalAiError code={error} />
            </div>
            <div className="sp-form-field">
                <label htmlFor={`${id}-model`}>{t('Model')}</label>
                <select id={`${id}-model`} disabled={!enabled || pending || !options.length} value={model} onChange={(event) => update({ model: event.target.value })}>
                    <option value="">{t('Select a model')}</option>
                    {options.map((name) => <option key={name} value={name}>{name}</option>)}
                </select>
            </div>
        </div>
    )
}

function renderSinglePanel(id, accountId, onClose, onRefreshAccount, searchQuery = '', appearance) {
    const q = searchQuery.trim().toLowerCase()
    const {
        themeDraft,
        setThemeDraft,
        themeBaselineRef,
        fontDraft,
        setFontDraft,
        fontBaselineRef,
        fontReady,
        toolbarStyleDraft,
        setToolbarStyleDraft,
        toolbarStyleBaselineRef,
        toolbarStyleReady,
    } = appearance
    switch (id) {
        case 'general_behavior': return <GeneralBehaviorSettings key="general-behavior" searchQuery={q} />
        case 'language': return <LanguageSettings key="language" searchQuery={q} />
        case 'sync': return <SyncSettings key="sync" searchQuery={q} />
        case 'keyboard_shortcuts': return <KeyboardShortcutsSettings key="keyboard-shortcuts" searchQuery={q} />
        case 'theme': return (
            <ThemeSettings
                accountId={accountId}
                searchQuery={q}
                themeDraft={themeDraft}
                setThemeDraft={setThemeDraft}
                themeBaselineRef={themeBaselineRef}
            />
        )
        case 'font': return (
            <FontSettings
                accountId={accountId}
                searchQuery={q}
                fontDraft={fontDraft}
                setFontDraft={setFontDraft}
                fontBaselineRef={fontBaselineRef}
                fontReady={fontReady}
            />
        )
        case 'layout': return (
            <LayoutSettings
                accountId={accountId}
                searchQuery={q}
                layoutDraft={appearance.layoutDraft}
                setLayoutDraft={appearance.setLayoutDraft}
                layoutBaselineRef={appearance.layoutBaselineRef}
                layoutReady={appearance.layoutReady}
            />
        )
        case 'toolbar': return (
            <ToolbarSettings
                searchQuery={q}
                toolbarStyleDraft={toolbarStyleDraft}
                setToolbarStyleDraft={setToolbarStyleDraft}
                toolbarStyleBaselineRef={toolbarStyleBaselineRef}
                toolbarStyleReady={toolbarStyleReady}
            />
        )
        case 'mailbox_label_list': return (
            <>
                <MailboxListCountDisplaySettings accountId={accountId} onRefreshAccount={onRefreshAccount} searchQuery={q} />
                <div className="sp-section-divider" style={{ margin: '32px 0' }} />
                <MailboxOrderSettings accountId={accountId} onRefreshAccount={onRefreshAccount} searchQuery={q} />
                <div className="sp-section-divider" style={{ margin: '40px 0' }} />
                <LabelOrderSettings accountId={accountId} onRefreshAccount={onRefreshAccount} searchQuery={q} />
            </>
        )
        case 'list_display': return <ListDisplaySettings accountId={accountId} key={`list-display-${accountId}`} searchQuery={q} />
        case 'mail_reading': return <MailReadingSettings searchQuery={q} />
        case 'thread_view': return <ThreadViewSettings accountId={accountId} key={`thread-view-${accountId}`} searchQuery={q} />
        case 'imap': return <ServerSettings accountId={accountId} type="imap" key={`imap-${accountId}`} searchQuery={q} />
        case 'smtp': return <ServerSettings accountId={accountId} type="smtp" key={`smtp-${accountId}`} searchQuery={q} />
        case 'compose': return <ComposeSettings accountId={accountId} key={`compose-${accountId}`} searchQuery={q} />
        case 'rules': return <RulesSettings accountId={accountId} />
        case 'identities_snippets': return <IdentitiesSnippetsEditor accountId={accountId} />
        case 'notifications': return <NotificationSettings accountId={accountId} key={`notifications-${accountId}`} searchQuery={q} />
        case 'remote_images': return <RemoteImagesSettings accountId={accountId} key={`remote-images-${accountId}`} searchQuery={q} />
        case 'read_behavior': return <ReadBehaviorSettings accountId={accountId} key={`read-behavior-${accountId}`} searchQuery={q} />
        case 'offline': return <OfflineSettings accountId={accountId} key={`offline-${accountId}`} searchQuery={q} />
        case 'local_ai': return <LocalAiSettings searchQuery={q} />
        case 'links': return <LinksSettings key="links" searchQuery={q} />
        case 'blocked': return <BlockedSendersSettings accountId={accountId} key={`blocked-${accountId}`} searchQuery={q} />
        case 'spam_filter': return <SpamFilterSettings accountId={accountId} key={`spam-filter-${accountId}`} searchQuery={q} />
        case 'encryption': return <EncryptionSettings accountId={accountId} searchQuery={q} />
        case 'uninstall': return <UninstallSettings key="uninstall" searchQuery={q} />
        case 'accounts_manage': return <AccountsSettings accountId={accountId} onClose={onClose} searchQuery={q} />
        default: return null
    }
}

/* ─── Main component ────────────────────────────────────────────── */
function SettingsPage(props) {
    const { onClose, onRefreshAccount } = props
    const { t } = useTranslation()
    const [search, setSearch] = useState('')
    const searchQuery = search.trim().toLowerCase()
    const filteredCategories = useMemo(() => {
        if (!searchQuery) return CATEGORIES
        return CATEGORIES
            .map((cat) => {
                const catMatches = textMatchesSearch(`${t(cat.label)} ${cat.label}`, searchQuery)
                const filteredChildren = cat.children.filter((ch) => (
                    panelMatchesSearch(ch.id, searchQuery, `${t(ch.label)} ${ch.label}`)
                ))
                if (catMatches || filteredChildren.length > 0) {
                    return { ...cat, children: catMatches ? cat.children : filteredChildren }
                }
                return null
            })
            .filter(Boolean)
    }, [searchQuery, t])
    const [expanded, setExpanded] = useState({ accounts: false, general: false, appearance: false, email: false, security: false })
    const [selected, setSelected] = useState('appearance')
    const searchRef = useRef(null)
    const settingsWrapRef = useRef(null)
    const quitDialogRef = useRef(null)
    const [nestedModalCount, setNestedModalCount] = useState(0)
    const nestedModalContextValue = useMemo(
        () => ({
            enter: () => setNestedModalCount((c) => c + 1),
            leave: () => setNestedModalCount((c) => Math.max(0, c - 1)),
        }),
        [],
    )

    const draftsRef = useRef(new Map())
    const [draftTick, setDraftTick] = useState(0)
    const bumpDrafts = useCallback(() => setDraftTick((t) => t + 1), [])
    const registerDraft = useCallback(
        (id, entry) => {
            draftsRef.current.set(id, entry)
            bumpDrafts()
        },
        [bumpDrafts],
    )
    const unregisterDraft = useCallback(
        (id) => {
            if (draftsRef.current.delete(id)) bumpDrafts()
        },
        [bumpDrafts],
    )
    const draftContextValue = useMemo(
        () => ({ register: registerDraft, unregister: unregisterDraft }),
        [registerDraft, unregisterDraft],
    )

    // draftsRef is a ref, so it never triggers a recompute on its own; draftTick
    // is bumped whenever a draft registers or changes and is the only signal here.
    const dirtyDraftEntries = useMemo(
        () => Array.from(draftsRef.current.entries()).map(([id, data]) => ({ id, ...data })),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [draftTick],
    )
    const dirtyCount = dirtyDraftEntries.length

    const [dockExpanded, setDockExpanded] = useState(false)
    const [dockSaving, setDockSaving] = useState(false)
    const [rowSavingId, setRowSavingId] = useState(null)
    const [quitOpen, setQuitOpen] = useState(false)

    const themeBaselineRef = useRef(getStoredThemePreference())
    const [themeDraft, setThemeDraft] = useState(() => ({ ...getStoredThemePreference() }))
    const fontBaselineRef = useRef((localStorage.getItem('font') || 'Inter').trim() || 'Inter')
    const [fontDraft, setFontDraft] = useState(() => fontBaselineRef.current)
    const [fontReady, setFontReady] = useState(false)

    const layoutBaselineRef = useRef(null)
    const [layoutDraft, setLayoutDraft] = useState(null)
    const [layoutReady, setLayoutReady] = useState(false)
    const toolbarStyleBaselineRef = useRef('icon_text_small')
    const [toolbarStyleDraft, setToolbarStyleDraft] = useState('icon_text_small')
    const [toolbarStyleReady, setToolbarStyleReady] = useState(false)

    const finalizeClose = useCallback(() => {
        setQuitOpen(false)
        onClose()
    }, [onClose])

    const requestClose = useCallback(() => {
        if (quitOpen) {
            setQuitOpen(false)
            return
        }
        if (draftsRef.current.size > 0) {
            setQuitOpen(true)
            return
        }
        onClose()
    }, [onClose, quitOpen])

    const runSaveAll = useCallback(async () => {
        const entries = Array.from(draftsRef.current.values())
        for (const e of entries) {
            await e.save()
        }
        if (onRefreshAccount) await onRefreshAccount()
    }, [onRefreshAccount])

    const handleDockSaveAll = useCallback(async () => {
        setDockSaving(true)
        try {
            await runSaveAll()
        } catch (err) {
            console.error(err)
        } finally {
            setDockSaving(false)
        }
    }, [runSaveAll])

    const handleDockRevertAll = useCallback(() => {
        Array.from(draftsRef.current.values()).forEach((e) => e.revert())
    }, [])

    const handleQuitSaveAll = useCallback(async () => {
        setDockSaving(true)
        try {
            await runSaveAll()
            finalizeClose()
        } catch (err) {
            console.error(err)
        } finally {
            setDockSaving(false)
        }
    }, [runSaveAll, finalizeClose])

    const handleQuitDiscard = useCallback(() => {
        Array.from(draftsRef.current.values()).forEach((e) => e.revert())
        finalizeClose()
    }, [finalizeClose])

    const handleRowSave = useCallback(
        async (rowId) => {
            const e = draftsRef.current.get(rowId)
            if (!e) return
            setRowSavingId(rowId)
            try {
                await e.save()
                if (onRefreshAccount) await onRefreshAccount()
            } catch (err) {
                console.error(err)
            } finally {
                setRowSavingId(null)
            }
        },
        [onRefreshAccount],
    )

    const handleRowRevert = useCallback((rowId) => {
        const e = draftsRef.current.get(rowId)
        if (e) e.revert()
    }, [])

    const accountId = useMemo(() => {
        const id = Number(props.accountId ?? localStorage.getItem('current_account_id'))
        return Number.isSafeInteger(id) && id > 0 ? id : null
    }, [props.accountId])

    useEffect(() => {
        if (!accountId) {
            const f = (localStorage.getItem('font') || 'Inter').trim() || 'Inter'
            fontBaselineRef.current = f
            setFontDraft(f)
            applyAppFontFamily(f)
            setFontReady(true)

            const l = localStorage.getItem('layout')
            let nextL = { top: ['main', 'tabs'], bottom: ['tools'], left: ['apps', 'mailboxes', 'maillist'], right: [] }
            if (l) { try { nextL = JSON.parse(l) } catch (e) { console.debug('[SettingsPage] Failed to parse settings value:', e) } }
            layoutBaselineRef.current = nextL
            setLayoutDraft(nextL)
            setLayoutReady(true)

            const localToolbar = normalizeToolbarStyle(localStorage.getItem('toolbar_style') || 'icon_text_small')
            toolbarStyleBaselineRef.current = localToolbar
            setToolbarStyleDraft(localToolbar)
            setToolbarStyleReady(true)
            return
        }
        let active = true
        setFontReady(false)
        setToolbarStyleReady(false)
        apiFetch(`/api/account/${accountId}/settings`, { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : Promise.reject(r)))
            .then((data) => {
                if (!active) return
                const raw = (data.font ?? '').toString().trim()
                const next = raw || 'Inter'
                fontBaselineRef.current = next
                setFontDraft(next)
                applyAppFontFamily(next)
                setFontReady(true)

                const rawLayout = data.layout
                let nextLayout = { top: ['main', 'tabs'], bottom: ['tools'], left: ['apps', 'mailboxes', 'maillist'], right: [] }
                if (rawLayout) { try { nextLayout = JSON.parse(rawLayout) } catch (e) { console.debug('[SettingsPage] Failed to parse settings value:', e) } }
                layoutBaselineRef.current = nextLayout
                setLayoutDraft(nextLayout)
                setLayoutReady(true)

                const nextToolbarStyle = normalizeToolbarStyle(data.toolbar_style || data.toolbarStyle || localStorage.getItem('toolbar_style'))
                toolbarStyleBaselineRef.current = nextToolbarStyle
                setToolbarStyleDraft(nextToolbarStyle)
                setToolbarStyleReady(true)
                localStorage.setItem('toolbar_style', nextToolbarStyle)
            })
            .catch(() => {
                if (!active) return
                const f = (localStorage.getItem('font') || 'Inter').trim() || 'Inter'
                fontBaselineRef.current = f
                setFontDraft(f)
                applyAppFontFamily(f)
                setFontReady(true)

                const l = localStorage.getItem('layout')
                let nextL = { top: ['main', 'tabs'], bottom: ['tools'], left: ['apps', 'mailboxes', 'maillist'], right: [] }
                if (l) { try { nextL = JSON.parse(l) } catch (e) { console.debug('[SettingsPage] Failed to parse settings value:', e) } }
                layoutBaselineRef.current = nextL
                setLayoutDraft(nextL)
                setLayoutReady(true)

                const localToolbar = normalizeToolbarStyle(localStorage.getItem('toolbar_style') || 'icon_text_small')
                toolbarStyleBaselineRef.current = localToolbar
                setToolbarStyleDraft(localToolbar)
                setToolbarStyleReady(true)
            })
        return () => {
            active = false
        }
    }, [accountId])

    const appearance = useMemo(
        () => ({
            themeDraft,
            setThemeDraft,
            themeBaselineRef,
            fontDraft,
            setFontDraft,
            fontBaselineRef,
            fontReady,
            layoutDraft,
            setLayoutDraft,
            layoutBaselineRef,
            layoutReady,
            toolbarStyleDraft,
            setToolbarStyleDraft,
            toolbarStyleBaselineRef,
            toolbarStyleReady,
        }),
        [themeDraft, fontDraft, fontReady, layoutDraft, layoutReady, toolbarStyleDraft, toolbarStyleReady],
    )

    const requestCloseRef = useRef(requestClose)
    const dockSavingRef = useRef(dockSaving)
    useEffect(() => {
        requestCloseRef.current = requestClose
        dockSavingRef.current = dockSaving
    })

    useEffect(() => {
        if (quitOpen || nestedModalCount > 0 || !settingsWrapRef.current) return undefined
        return createFocusTrap(settingsWrapRef.current, {
            onEscape: () => requestCloseRef.current(),
        })
    }, [quitOpen, nestedModalCount])

    useEffect(() => {
        if (!quitOpen || !quitDialogRef.current) return undefined
        return createFocusTrap(quitDialogRef.current, {
            onEscape: () => {
                if (!dockSavingRef.current) setQuitOpen(false)
            },
        })
    }, [quitOpen])

    useEffect(() => {
        searchRef.current?.focus()
    }, [])

    useEffect(() => {
        if (dirtyCount === 0) setDockExpanded(false)
    }, [dirtyCount])

    useEffect(() => {
        if (searchQuery.trim()) {
            setSelected('search_results')
        } else {
            setSelected((prev) => (prev === 'search_results' ? 'appearance' : prev))
        }
    }, [searchQuery])

    const handleSelectSearchResults = useCallback(() => {
        setSelected('search_results')
    }, [])

    const handleSelectPanelFromSearch = useCallback((panelId) => {
        const parent = CATEGORIES.find((c) => c.children.some((ch) => ch.id === panelId))
        if (parent) {
            setExpanded((prev) => ({ ...prev, [parent.id]: true }))
        }
        setSelected(panelId)
    }, [])

    const toggleExpand = (id, e) => {
        e.stopPropagation()
        setExpanded((prev) => ({ ...prev, [id]: !prev[id] }))
    }

    const handleSelectParent = (id) => {
        setSelected(id)
        setExpanded((prev) => ({ ...prev, [id]: true }))
    }

    return (
        <div className="sp-backdrop" onClick={requestClose}>
            <div ref={settingsWrapRef} className="sp-settings-wrap" role="dialog" aria-modal="true" aria-label={t('Settings')}>
            <SettingsNestedModalContext.Provider value={nestedModalContextValue}>
            <SettingsDraftContext.Provider value={draftContextValue}>
                <div className="sp-modal" onClick={(e) => e.stopPropagation()}>
                    <div className="sp-modal__body">
                {/* ── Sidebar ── */}
                <aside className="sp-sidebar">
                    <div className="sp-sidebar__header">
                        <span className="sp-sidebar__title">{t('Settings')}</span>
                        <button
                            type="button"
                            className="sp-close-btn"
                            onClick={requestClose}
                            aria-label={t('Close settings')}
                        >
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                                <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
                            </svg>
                        </button>
                    </div>

                    {/* Search */}
                    <div className="sp-search-wrap">
                        <span className="sp-search-icon" aria-hidden="true">
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                                <circle cx="11" cy="11" r="8" /><line x1="21" y1="21" x2="16.65" y2="16.65" />
                            </svg>
                        </span>
                        <input
                            ref={searchRef}
                            type="text"
                            className="sp-search-input"
                            aria-label={t('Search settings…')}
                            placeholder={t('Search settings…')}
                            value={search}
                            onChange={(e) => setSearch(e.target.value)}
                        />
                        {search && (
                            <button type="button" className="sp-search-clear" onClick={() => setSearch('')} aria-label={t('Clear')}>
                                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                                    <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
                                </svg>
                            </button>
                        )}
                    </div>

                    {/* Tree */}
                    <nav className="sp-tree">
                        {searchQuery.trim() && (
                            <div className="sp-tree__group">
                                <div
                                    className={`sp-tree__parent ${selected === 'search_results' ? 'active' : ''}`}
                                    onClick={handleSelectSearchResults}
                                    role="button"
                                    tabIndex={0}
                                    onKeyDown={(e) => e.key === 'Enter' && handleSelectSearchResults()}
                                >
                                    <span className="sp-tree__parent-label">{t('Search Results')}</span>
                                </div>
                            </div>
                        )}
                        {filteredCategories.length === 0 && searchQuery.trim() && (
                            <div className="sp-tree__empty" role="status">{t('No results')}</div>
                        )}
                        {filteredCategories.map((cat) => (
                            <div key={cat.id} className="sp-tree__group">
                                <div
                                    className={`sp-tree__parent ${selected === cat.id ? 'active' : ''}`}
                                    onClick={() => handleSelectParent(cat.id)}
                                    role="button"
                                    tabIndex={0}
                                    onKeyDown={(e) => e.key === 'Enter' && handleSelectParent(cat.id)}
                                >
                                    <span className="sp-tree__parent-label">
                                        <HighlightMatch text={t(cat.label)} query={searchQuery} />
                                    </span>
                                    <button
                                        type="button"
                                        className={`sp-tree__chevron ${expanded[cat.id] ? 'expanded' : ''}`}
                                        onClick={(e) => toggleExpand(cat.id, e)}
                                        aria-label={expanded[cat.id] ? t('Collapse') : t('Expand')}
                                    >
                                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                                            <polyline points="9 18 15 12 9 6" />
                                        </svg>
                                    </button>
                                </div>

                                {expanded[cat.id] && (
                                    <div className="sp-tree__children">
                                        {cat.children.map((child) => (
                                            <div
                                                key={child.id}
                                                className={`sp-tree__child ${selected === child.id ? 'active' : ''}`}
                                                onClick={() => setSelected(child.id)}
                                                role="button"
                                                tabIndex={0}
                                                onKeyDown={(e) => e.key === 'Enter' && setSelected(child.id)}
                                            >
                                                <span className="sp-tree__child-dot" aria-hidden="true" />
                                                <HighlightMatch text={t(child.label)} query={searchQuery} />
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>
                        ))}
                    </nav>
                </aside>

                {/* ── Content ── */}
                <main className="sp-content">
                    <div className="sp-content__inner">
                        {selected === 'search_results' ? (
                            <SearchResultsPage
                                filteredCategories={filteredCategories}
                                searchQuery={searchQuery}
                                onSelectPanel={handleSelectPanelFromSearch}
                                onSelectCategory={handleSelectParent}
                                onClearSearch={() => {
                                    setSearch('')
                                    searchRef.current?.focus()
                                }}
                                accountId={accountId}
                                onClose={requestClose}
                                onRefreshAccount={onRefreshAccount}
                                appearance={appearance}
                            />
                        ) : (
                            renderContent(selected, accountId, requestClose, onRefreshAccount, searchQuery, appearance)
                        )}
                    </div>
                </main>
                    </div>
                </div>
            </SettingsDraftContext.Provider>
            </SettingsNestedModalContext.Provider>

            {dirtyCount > 0 && (
                <div className="sp-dock" role="region" aria-label={t('Unsaved settings')} onClick={(e) => e.stopPropagation()}>
                    <div className="sp-dock__main">
                        <button
                            type="button"
                            className="sp-dock__toggle"
                            onClick={() => setDockExpanded((v) => !v)}
                            aria-expanded={dockExpanded}
                            aria-label={dockExpanded ? t('Collapse') : t('Expand')}
                        >
                            {dockExpanded ? '▼' : '▶'}
                        </button>
                        <span className="sp-dock__summary">
                            {t('Settings changed ({{total}})', { total: dirtyCount })}
                        </span>
                        <div className="sp-dock__actions">
                            <button
                                type="button"
                                className="sp-dock__btn sp-dock__btn--primary"
                                onClick={handleDockSaveAll}
                                disabled={dockSaving || rowSavingId != null}
                            >
                                {dockSaving ? t('Saving…') : t('Save all')}
                            </button>
                            <button
                                type="button"
                                className="sp-dock__btn"
                                onClick={handleDockRevertAll}
                                disabled={dockSaving || rowSavingId != null}
                            >
                                {t('Discard all')}
                            </button>
                        </div>
                    </div>
                    {dockExpanded && (
                        <ul className="sp-dock__list">
                            {dirtyDraftEntries.map((row) => (
                                <li key={row.id} className="sp-dock__row">
                                    <span className="sp-dock__row-label">{row.label}</span>
                                    <div className="sp-dock__row-actions">
                                        <button
                                            type="button"
                                            className="sp-dock__btn sp-dock__btn--small"
                                            onClick={() => handleRowSave(row.id)}
                                            disabled={dockSaving || rowSavingId != null}
                                        >
                                            {rowSavingId === row.id ? '…' : t('Save')}
                                        </button>
                                        <button
                                            type="button"
                                            className="sp-dock__btn sp-dock__btn--small sp-dock__btn--ghost"
                                            onClick={() => handleRowRevert(row.id)}
                                            disabled={dockSaving || rowSavingId != null}
                                        >
                                            {t('Cancel')}
                                        </button>
                                    </div>
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
            )}
            </div>

            {quitOpen && (
                <div
                    className="sp-quit-layer"
                    role="dialog"
                    aria-modal="true"
                    aria-labelledby="sp-quit-title"
                    onClick={() => !dockSaving && setQuitOpen(false)}
                >
                    <div ref={quitDialogRef} className="sp-quit-card" onClick={(e) => e.stopPropagation()}>
                        <p id="sp-quit-title" className="sp-quit-card__title">
                            {t('Unsaved changes')}
                        </p>
                        <p className="sp-quit-card__desc">
                            {t('Your changes will be lost if you leave without saving.')}
                        </p>
                        <div className="sp-quit-card__actions">
                            <button
                                type="button"
                                className="sp-dock__btn sp-dock__btn--primary sp-quit-card__btn-wide"
                                onClick={handleQuitSaveAll}
                                disabled={dockSaving}
                            >
                                {dockSaving ? t('Saving…') : t('Save all')}
                            </button>
                            <button
                                type="button"
                                className="sp-dock__btn"
                                onClick={handleQuitDiscard}
                                disabled={dockSaving}
                            >
                                {t('Discard all')}
                            </button>
                            <button
                                type="button"
                                className="sp-dock__btn sp-dock__btn--ghost"
                                onClick={() => setQuitOpen(false)}
                                disabled={dockSaving}
                            >
                                {t('Stay')}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    )
}

export default SettingsPage
