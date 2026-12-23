import { useCallback, useEffect, useMemo, useState } from 'react'
import { getTempAccountForm, clearTempAccountForm } from '../utils/setupSession'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { apiFetch } from '../utils/api'
import { notify } from '../utils/notify.js'
import { hydrateAccountSession } from '../utils/accountStorage.js'
import { diagnoseConnectionError } from '../utils/providerAutoconfig.js'
import LanguageSelector from '../components/LanguageSelector.jsx'
import { SetupWizardStepper, ConnectionTestFeedback } from './setup/SetupWizardStepper.jsx'
import './OfflineSetupPage.css'

function normalizeFolderPath(path) {
  if (path.startsWith('Folders/')) return path.slice('Folders/'.length)
  return path
}

function normalizeLabelPath(path) {
  if (path.startsWith('Labels/')) return path.slice('Labels/'.length)
  return path
}


function hasMinimumAccountForm(formData) {
  // We need at least the email to finalize. For mailbox preview we also want IMAP details.
  return !!(formData && typeof formData.email === 'string' && formData.email.trim())
}

function buildTreeNodes(paths, nodeType) {
  const root = []
  const insert = (parts) => {
    let level = root
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]
      const nodePath = parts.slice(0, i + 1).join('/')
      const key = `${nodeType}:${nodePath}`
      let node = level.find((n) => n.key === key)
      if (!node) {
        node = {
          key,
          name: part,
          nodeType,
          valuePath: nodePath,
          children: [],
          real: true,
        }
        level.push(node)
      }
      level = node.children
    }
  }

  paths
    .filter(Boolean)
    .map((p) => p.trim())
    .filter(Boolean)
    .forEach((path) => {
      const normalized = nodeType === 'folder' ? normalizeFolderPath(path) : normalizeLabelPath(path)
      const parts = normalized.split('/').filter(Boolean)
      if (parts.length) insert(parts)
    })

  const sortNodes = (nodes) => {
    nodes.sort((a, b) => a.name.localeCompare(b.name, 'tr'))
    nodes.forEach((n) => sortNodes(n.children))
  }
  sortNodes(root)
  return root
}

function OfflineSetupPage() {
  const { t } = useTranslation()
  const navigate = useNavigate()

  const [loading, setLoading] = useState(true)
  const [finalizing, setFinalizing] = useState(false)
  const [error, setError] = useState('')
  const [errorDiagnosis, setErrorDiagnosis] = useState(null)
  const [folders, setFolders] = useState([])
  const [labels, setLabels] = useState([])

  const [selectedPrefixes, setSelectedPrefixes] = useState(() => new Set(['all']))
  const [excludedExact, setExcludedExact] = useState(() => new Set())
  const [expanded, setExpanded] = useState(() => new Set(['all', 'group:folders', 'group:labels']))
  const [policyMode, setPolicyMode] = useState('all')
  const [policyValues, setPolicyValues] = useState({ by_days: '30', by_count: '1000' })
  const policyValue = policyValues[policyMode] ?? ''
  const policyLimit = Number(policyValue)
  const policyValid = policyMode === 'all' || (Number.isSafeInteger(policyLimit) && policyLimit > 0)
  const [cacheRawRfc822, setCacheRawRfc822] = useState(true)

  const folderTree = useMemo(() => buildTreeNodes(folders, 'folder'), [folders])
  const labelTree = useMemo(() => buildTreeNodes(labels, 'label'), [labels])

  const fetchMailboxPreview = useCallback(async () => {
    setLoading(true)
    setError('')
    setErrorDiagnosis(null)
    let formData = null
    try {
      formData = getTempAccountForm()
      if (!hasMinimumAccountForm(formData)) {
        setError(t('Missing account setup data. Please go back to Login and try again.'))
        setFolders([])
        setLabels([])
        return
      }
      const isGmail = formData.provider === 'gmail'
      const response = isGmail
        ? await apiFetch('/api/oauth/google/mailboxes-preview', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ flow_id: formData.flowId || '' }),
          })
        : await apiFetch('/api/auth/mailboxes-preview', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              email: formData.email || '',
              imapServer: formData.imapServer || '',
              imapPort: formData.imapPort || '',
              password: formData.password || '',
              sslMode: formData.sslMode || 'SSL',
            }),
          })
      if (!response.ok) {
        const data = await response.json().catch(() => ({}))
        throw new Error(data.message || 'Mailbox preview failed')
      }
      const data = await response.json()
      const fetchedFolders = Array.isArray(data.folders) ? data.folders : []
      const fetchedLabels = Array.isArray(data.labels) ? data.labels : []
      setFolders(fetchedFolders)
      setLabels(fetchedLabels)
    } catch (err) {
      const diagnosis = diagnoseConnectionError(err, formData || {})
      setErrorDiagnosis(diagnosis)
      if (err instanceof TypeError) {
        setError(t('Server could not be reached. The backend service (Flask) may not be running.'))
      } else {
        setError(err?.message || t('Unable to load mailboxes.'))
      }
      setFolders([])
      setLabels([])
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    fetchMailboxPreview()
  }, [fetchMailboxPreview])

  const hasInheritedSelection = (node) => {
    if (selectedPrefixes.has('all')) return true
    if (node.nodeType === 'folder' && selectedPrefixes.has('group:folders')) return true
    if (node.nodeType === 'label' && selectedPrefixes.has('group:labels')) return true
    for (const prefix of selectedPrefixes) {
      if (!prefix.includes(':')) continue
      if (!prefix.startsWith(`${node.nodeType}:`)) continue
      const p = prefix.split(':')[1]
      if (node.valuePath === p || node.valuePath.startsWith(`${p}/`)) {
        return true
      }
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
    const inherited = hasInheritedSelection(node)
    const excluded = excludedExact.has(node.key)
    return inherited && !excluded
  }

  const toggleNode = (node) => {
    const selected = isIncluded(node)
    if (selected) {
      if (selectedPrefixes.has(node.key)) {
        const next = new Set(selectedPrefixes)
        next.delete(node.key)
        setSelectedPrefixes(next)
        return
      }
      if (node.real && hasInheritedSelection(node)) {
        const nextEx = new Set(excludedExact)
        nextEx.add(node.key)
        setExcludedExact(nextEx)
      } else if (!node.real) {
        const next = new Set(selectedPrefixes)
        next.delete(node.key)
        setSelectedPrefixes(next)
      }
      return
    }

    if (node.real && hasInheritedSelection(node)) {
      const nextEx = new Set(excludedExact)
      nextEx.delete(node.key)
      setExcludedExact(nextEx)
      return
    }
    const next = new Set(selectedPrefixes)
    next.add(node.key)
    setSelectedPrefixes(next)
  }

	  const finalizeAndContinue = async () => {
    if (!policyValid || finalizing) return
    const includeRules = []
    const addInclude = (nodePath, nodeType, source = 'user') => {
      includeRules.push({
        node_path: nodePath,
        node_type: nodeType,
        rule_type: 'include_prefix',
        source,
      })
    }

    if (selectedPrefixes.has('all')) {
      addInclude('*', 'folder', 'inherited')
      addInclude('*', 'label', 'inherited')
    } else {
      if (selectedPrefixes.has('group:folders')) addInclude('*', 'folder', 'inherited')
      if (selectedPrefixes.has('group:labels')) addInclude('*', 'label', 'inherited')
    }

    for (const key of selectedPrefixes) {
      if (!key.includes(':')) continue
      if (key === 'group:folders' || key === 'group:labels') continue
      const separator = key.indexOf(':')
      const nodeType = key.slice(0, separator)
      const nodePath = key.slice(separator + 1)
      addInclude(nodePath, nodeType, 'user')
    }

    const excludeRules = Array.from(excludedExact).map((key) => {
      const separator = key.indexOf(':')
      const nodeType = key.slice(0, separator)
      const nodePath = key.slice(separator + 1)
      return {
        node_path: nodePath,
        node_type: nodeType,
        rule_type: 'exclude_exact',
        source: 'user',
      }
    })

    const dedupe = new Map()
    for (const rule of [...includeRules, ...excludeRules]) {
      dedupe.set(`${rule.node_type}|${rule.rule_type}|${rule.node_path}`, rule)
    }
    const downloadRules = Array.from(dedupe.values())

    const offline = {
      enabled: true,
      download_rules: downloadRules,
      initial_sync_policy: {
        mode: policyMode,
        value: policyMode === 'all' ? null : policyLimit,
      },
      cache_raw_rfc822: cacheRawRfc822,
    }

	    const formData = getTempAccountForm()
      if (!hasMinimumAccountForm(formData)) {
        notify.warning(t('Missing account setup data. Please go back to Login and try again.'))
        navigate('/login')
        return
      }
	    const language = localStorage.getItem('temp_language') || 'en'
	    const font = localStorage.getItem('temp_font') || 'Inter'
	    const themeMode = localStorage.getItem('temp_theme_mode') || 'manual'
	    const themeName = localStorage.getItem('temp_theme_name') || 'light'
	    const theme = themeMode === 'manual' ? themeName : 'SYSTEM'

    setFinalizing(true)
    try {
      const isGmail = formData.provider === 'gmail'
      const response = isGmail
        ? await apiFetch('/api/oauth/google/finalize', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              flow_id: formData.flowId || '',
              language,
              font,
              theme,
              offline,
            }),
          })
        : await apiFetch('/api/account/finalize', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              account: formData,
              language,
              font,
              theme,
              offline,
            }),
          })
      const result = await response.json().catch(() => ({}))
      if (!response.ok) {
        throw new Error(result.message || 'Finalize failed')
      }

      hydrateAccountSession({
        account_id: result.account_id,
        email_address: result.email_address || formData.email,
        display_name: result.display_name || formData.displayName,
        provider_type: result.provider_type,
        imap_host: result.imap_host || formData.imapServer,
        imap_port: result.imap_port || formData.imapPort,
        smtp_host: result.smtp_host || formData.smtpServer,
        smtp_port: result.smtp_port || formData.smtpPort,
        ssl_mode: result.ssl_mode || formData.sslMode,
        language,
        font,
        theme,
      })
      clearTempAccountForm()

	      navigate('/dashboard')
	    } catch (err) {
	      setFinalizing(false)
	      console.error('Error finalizing account:', err)
        if (err instanceof TypeError) {
          notify.error(t('Server could not be reached. The backend service (Flask) may not be running.'))
        } else if (err?.message) {
          notify.error(err.message)
        } else {
          notify.error(t('An error occurred during saving.'))
        }
	    }
	  }

  const toggleExpand = (key) => {
    const next = new Set(expanded)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    setExpanded(next)
  }

  const renderNode = (node, depth = 0) => {
    const hasChildren = Array.isArray(node.children) && node.children.length > 0
    const open = expanded.has(node.key)
    return (
      <div key={node.key} className="off-node">
        <div className="off-node__row" style={{ paddingInlineStart: `${depth * 14}px` }}>
          {hasChildren ? (
            <button type="button" className={`off-chevron ${open ? 'open' : ''}`} aria-expanded={open} aria-label={node.real ? node.name : t(node.name)} onClick={() => toggleExpand(node.key)}>
              ❯
            </button>
          ) : (
            <span className="off-chevron-placeholder" />
          )}
          <label className="off-node__label">
            <input type="checkbox" checked={isIncluded(node)} onChange={() => toggleNode(node)} />
            <span dir={node.real ? 'auto' : undefined}>{node.real ? node.name : t(node.name)}</span>
          </label>
        </div>
        {hasChildren && open && (
          <div className="off-node__children">{node.children.map((child) => renderNode(child, depth + 1))}</div>
        )}
      </div>
    )
  }

  const tree = [
    {
      key: 'all',
      name: 'All',
      real: false,
      children: [
        { key: 'group:folders', name: 'Folders', real: false, children: folderTree },
        { key: 'group:labels', name: 'Labels', real: false, children: labelTree },
      ],
    },
  ]

  return (
    <div className="offline-setup-page">
      <div className="offline-setup-card">
        <LanguageSelector />
        <div className="onboarding-header">
          <button type="button" className="onboarding-back-btn" onClick={() => navigate('/theme')}>
            {t('Back')}
          </button>
          <h2 className="sticky-title">{t('Offline Setup')}</h2>
        </div>
        <SetupWizardStepper currentStep={finalizing ? 5 : 4} compact />
        <p className="off-subtitle">{t('Choose folders and labels for offline usage')}</p>

        {loading ? (
          <div className="off-loading">{t('Loading mailboxes...')}</div>
        ) : error ? (
          <div className="off-error">
            {errorDiagnosis ? (
              <ConnectionTestFeedback status="error" diagnosis={errorDiagnosis} />
            ) : (
              <p>{error}</p>
            )}
            <button type="button" onClick={fetchMailboxPreview}>{t('Try again')}</button>
          </div>
        ) : (
          <div className="off-tree">{tree.map((node) => renderNode(node))}</div>
        )}

        <div className="off-policy">
          <h3>{t('Initial Download Policy')}</h3>
          <div className="off-policy__modes">
            <label>
              <input type="radio" name="mode" value="all" checked={policyMode === 'all'} onChange={() => setPolicyMode('all')} />
              {t('All Emails')}
            </label>
            <label>
              <input type="radio" name="mode" value="by_days" checked={policyMode === 'by_days'} onChange={() => setPolicyMode('by_days')} />
              {t('By Days')}
            </label>
            <label>
              <input type="radio" name="mode" value="by_count" checked={policyMode === 'by_count'} onChange={() => setPolicyMode('by_count')} />
              {t('By Mail Count')}
            </label>
          </div>
          {policyMode !== 'all' && (
            <input
              type="number"
              min="1"
              aria-label={policyMode === 'by_days' ? t('By Days') : t('By Mail Count')}
              value={policyValue}
              placeholder={policyMode === 'by_days' ? '30' : '1000'}
              onChange={(e) => setPolicyValues((values) => ({ ...values, [policyMode]: e.target.value }))}
            />
          )}
          <label style={{ display: 'flex', gap: '10px', alignItems: 'center', marginTop: '12px' }}>
            <input type="checkbox" checked={cacheRawRfc822} onChange={(e) => setCacheRawRfc822(e.target.checked)} />
            <span>{t('Cache attachments for offline use')}</span>
          </label>
        </div>

        <button type="button" className="continue-button" onClick={finalizeAndContinue} disabled={loading || finalizing || !policyValid}>
          {finalizing ? t('Finishing setup…') : t('Continue')}
        </button>
      </div>
    </div>
  )
}

export default OfflineSetupPage
