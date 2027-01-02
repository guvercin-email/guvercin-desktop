import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { verifyManifest } from '../utils/v010Api.js'
import { isDesktopRuntime as isDesktopBackendAvailable } from '../utils/runtime.js'
import { useTranslation } from 'react-i18next'
import {
  BACKUP_SECTIONS,
  CURRENT_APP_VERSION,
  MAX_MANIFEST_BYTES,
  checkBackupCompatibility,
  deriveManifestFingerprint,
  formatRecoveryFingerprint,
  parseBackupManifest,
  verifyManifestChecksums,
} from '../utils/backupIntegrity.js'
import './BackupRecoveryCard.css'

const SECTION_LABELS = Object.freeze({
  mail: 'Mail',
  calendar: 'Calendar',
  contacts: 'Contacts',
  tasks: 'Tasks',
  notes: 'Notes',
  smartViews: 'Smart Views',
  coldVault: 'Cold Vault',
  themeStudio: 'Theme Studio',
})

function formatByteSize(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null
  if (bytes < 1024) return `${bytes} B`
  const units = ['KiB', 'MiB', 'GiB']
  let value = bytes / 1024
  let unitIndex = 0
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024
    unitIndex += 1
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unitIndex]}`
}

function serializeInitialManifest(manifest) {
  if (manifest == null) return ''
  if (typeof manifest === 'string') return manifest
  try {
    return JSON.stringify(manifest, null, 2)
  } catch {
    return ''
  }
}

export default function BackupRecoveryCard({
  useBackendApi = isDesktopBackendAvailable(),
  manifest: manifestProp = null,
  actualChecksums = null,
  recoveryFingerprint: fingerprintProp = null,
  currentAppVersion = CURRENT_APP_VERSION,
  onManifestChange,
}) {
  const { t } = useTranslation()
  const id = useId()
  const fileInputRef = useRef(null)

  const [inputText, setInputText] = useState(() => serializeInitialManifest(manifestProp))
  const [hasUserOverride, setHasUserOverride] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [fileError, setFileError] = useState('')
  const [copyStatus, setCopyStatus] = useState('')

  useEffect(() => {
    setHasUserOverride(false)
    setInputText(serializeInitialManifest(manifestProp))
    setFileError('')
    setCopyStatus('')
  }, [manifestProp])

  const activeSource = useMemo(() => {
    if (hasUserOverride) {
      return inputText.trim() ? inputText : null
    }
    if (manifestProp !== null && manifestProp !== undefined && manifestProp !== '') {
      return manifestProp
    }
    return inputText.trim() ? inputText : null
  }, [hasUserOverride, inputText, manifestProp])

  const parsed = useMemo(() => {
    if (activeSource === null) return null
    return parseBackupManifest(activeSource)
  }, [activeSource])

  const compatibility = useMemo(() => {
    if (!parsed?.ok) return null
    return checkBackupCompatibility(parsed.manifest, currentAppVersion)
  }, [parsed, currentAppVersion])

  const local = useMemo(() => {
    if (!parsed?.ok || !actualChecksums) return null
    try {
      return verifyManifestChecksums(parsed.manifest, actualChecksums)
    } catch {
      return null
    }
  }, [parsed, actualChecksums])

  const [remote, setRemote] = useState(null)
  useEffect(() => {
    if (!useBackendApi || !local) return
    const controller = new AbortController()
    const { signal } = controller
    async function sync() {
      const result = await verifyManifest({
        manifest: parsed.manifest,
        actualChecksums: actualChecksums instanceof Map ? Object.fromEntries(actualChecksums) : actualChecksums,
      }, { signal })
      if (!result.ok) return
      const value = result.data.checksums
      if (typeof value?.ok !== 'boolean' || !Number.isInteger(value.verifiedCount)
        || ![value.missingFiles, value.mismatchedFiles, value.extraFiles].every(
          files => Array.isArray(files) && files.every(file => typeof file === 'string'),
        )) return
      if (!signal.aborted) setRemote({ source: local, value })
    }
    // The synchronous report remains available on cancellation or backend errors.
    sync().catch(() => {})
    return () => controller.abort()
  }, [useBackendApi, local, parsed, actualChecksums])
  const checksumResult = useBackendApi && remote?.source === local ? remote.value : local

  const fingerprintInfo = useMemo(() => {
    if (fingerprintProp != null) {
      try {
        return {
          formatted: formatRecoveryFingerprint(fingerprintProp),
          source: 'recovery',
          error: false,
        }
      } catch {
        return { formatted: '', source: 'recovery', error: true }
      }
    }
    if (!parsed?.ok) return null
    if (parsed.manifest.recoveryFingerprint) {
      try {
        return {
          formatted: formatRecoveryFingerprint(parsed.manifest.recoveryFingerprint),
          source: 'recovery',
          error: false,
        }
      } catch {
        return { formatted: '', source: 'recovery', error: true }
      }
    }
    const derived = deriveManifestFingerprint(parsed.manifest)
    return {
      formatted: formatRecoveryFingerprint(derived),
      source: 'manifest',
      error: false,
    }
  }, [fingerprintProp, parsed])

  useEffect(() => {
    if (!onManifestChange) return
    onManifestChange({
      ok: Boolean(parsed?.ok),
      manifest: parsed?.manifest ?? null,
      compatibility,
      checksums: checksumResult,
      fingerprint: fingerprintInfo?.formatted || null,
      errors: parsed?.errors ?? [],
    })
  }, [onManifestChange, parsed, compatibility, checksumResult, fingerprintInfo])

  function applyText(nextText) {
    setHasUserOverride(true)
    setInputText(nextText)
    setFileError('')
    setCopyStatus('')
  }

  async function readManifestFile(file) {
    if (!file) return
    setFileError('')
    setCopyStatus('')
    if (typeof file.size === 'number' && file.size > MAX_MANIFEST_BYTES) {
      setFileError(t('Manifest file exceeds the 2 MiB local inspection limit.'))
      return
    }
    try {
      const content = await file.text()
      applyText(content)
    } catch {
      setFileError(t('Could not read the selected manifest file.'))
    }
  }

  function handleFileInputChange(event) {
    const file = event.target.files?.[0]
    if (file) readManifestFile(file)
    event.target.value = ''
  }

  function handleDragOver(event) {
    event.preventDefault()
    if (!dragging) setDragging(true)
  }

  function handleDragLeave(event) {
    if (!event.currentTarget.contains(event.relatedTarget)) {
      setDragging(false)
    }
  }

  function handleDrop(event) {
    event.preventDefault()
    setDragging(false)
    const file = event.dataTransfer?.files?.[0]
    if (file) {
      readManifestFile(file)
      return
    }
    const text = event.dataTransfer?.getData?.('text/plain')
    if (text) applyText(text)
  }

  function handleClear() {
    setHasUserOverride(true)
    setInputText('')
    setFileError('')
    setCopyStatus('')
  }

  async function handleCopyFingerprint() {
    if (!fingerprintInfo?.formatted) return
    try {
      await navigator.clipboard.writeText(fingerprintInfo.formatted)
      setCopyStatus(t('Recovery fingerprint copied'))
    } catch {
      setCopyStatus(t('Could not copy fingerprint to clipboard'))
    }
  }

  const compatibilityMeta = useMemo(() => {
    if (!compatibility) return null
    if (compatibility.status === 'compatible') {
      return { tone: 'success', label: t('Compatible') }
    }
    if (compatibility.status === 'needs_migration') {
      return { tone: 'warning', label: t('Needs migration') }
    }
    return { tone: 'danger', label: t('Newer version (unsupported)') }
  }, [compatibility, t])

  const manifest = parsed?.ok ? parsed.manifest : null
  const includedSectionsCount = manifest
    ? BACKUP_SECTIONS.filter((key) => manifest.sections[key]?.included).length
    : 0
  const expectedFileCount = manifest ? Object.keys(manifest.fileChecksums).length : 0

  return (
    <section
      className="backup-recovery-card"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-desc`}
    >
      <header className="backup-recovery-card__header">
        <div className="backup-recovery-card__heading">
          <h2 id={`${id}-title`}>{t('Backup integrity & recovery kit')}</h2>
          <p id={`${id}-desc`} className="backup-recovery-card__subtitle">
            {t('Verify guvercin backup manifests and inspect recovery fingerprints locally — nothing leaves this device.')}
          </p>
        </div>
        {compatibilityMeta && (
          <span
            className={`backup-recovery-card__badge backup-recovery-card__badge--${compatibilityMeta.tone}`}
            data-status={compatibility.status}
            role="status"
          >
            {compatibilityMeta.label}
          </span>
        )}
      </header>

      <div
        className="backup-recovery-card__dropzone"
        data-dragging={dragging ? 'true' : 'false'}
        onDragOver={handleDragOver}
        onDragEnter={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <div className="backup-recovery-card__input-header">
          <label htmlFor={`${id}-manifest-input`} className="backup-recovery-card__label">
            {t('Backup manifest JSON')}
          </label>
          <div className="backup-recovery-card__actions">
            <button
              type="button"
              className="backup-recovery-card__btn"
              onClick={() => fileInputRef.current?.click()}
            >
              {t('Load manifest file')}
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              className="backup-recovery-card__file-input"
              aria-label={t('Select guvercin backup manifest file')}
              onChange={handleFileInputChange}
            />
            {(inputText.trim() || manifest) && (
              <button
                type="button"
                className="backup-recovery-card__btn"
                onClick={handleClear}
              >
                {t('Clear')}
              </button>
            )}
          </div>
        </div>
        <textarea
          id={`${id}-manifest-input`}
          className="backup-recovery-card__textarea"
          rows={5}
          spellCheck={false}
          value={inputText}
          onChange={(event) => applyText(event.target.value)}
          placeholder={t('Paste a guvercin backup manifest JSON or drop a manifest .json file here…')}
          aria-describedby={`${id}-drop-hint`}
        />
        <p id={`${id}-drop-hint`} className="backup-recovery-card__hint">
          {t('Local verification only. Never paste your backup passphrase or private recovery key.')}
        </p>
      </div>

      {fileError && (
        <div className="backup-recovery-card__alert backup-recovery-card__alert--danger" role="alert">
          {fileError}
        </div>
      )}

      {parsed && !parsed.ok && (
        <div className="backup-recovery-card__alert backup-recovery-card__alert--danger" role="alert">
          <strong>{t('Manifest validation failed')}</strong>
          <ul className="backup-recovery-card__list">
            {parsed.errors.map((err) => (
              <li key={err}>{err}</li>
            ))}
          </ul>
        </div>
      )}

      {parsed?.strippedSecretFields?.length > 0 && (
        <div className="backup-recovery-card__alert backup-recovery-card__alert--warning" role="alert">
          {t('Sensitive key fields were ignored and excluded from display. Keep raw keys and passphrases out of manifests.')}
        </div>
      )}

      {manifest && compatibility && (
        <>
          <div className="backup-recovery-card__panel">
            <h3>{t('Manifest overview')}</h3>
            <dl className="backup-recovery-card__meta">
              <div>
                <dt>{t('Backup app version')}</dt>
                <dd>
                  <bdi>{`guvercin ${manifest.appVersion}`}</bdi>
                </dd>
              </div>
              <div>
                <dt>{t('Installed version')}</dt>
                <dd>
                  <bdi>{`guvercin ${compatibility.currentVersion}`}</bdi>
                </dd>
              </div>
              <div>
                <dt>{t('Schema version')}</dt>
                <dd>{`v${manifest.schemaVersion}`}</dd>
              </div>
              <div>
                <dt>{t('Created')}</dt>
                <dd>
                  <bdi>{manifest.createdAt}</bdi>
                </dd>
              </div>
              <div>
                <dt>{t('Encryption')}</dt>
                <dd>
                  {manifest.encrypted
                    ? t('Encrypted ({{cipher}})', { cipher: manifest.cipher })
                    : t('Unencrypted')}
                </dd>
              </div>
            </dl>

            {compatibility.warnings.length > 0 && (
              <div className="backup-recovery-card__notes">
                <h4>{t('Compatibility warnings')}</h4>
                <ul className="backup-recovery-card__list">
                  {compatibility.warnings.map((warning) => (
                    <li
                      key={warning.code}
                      className={`backup-recovery-card__note backup-recovery-card__note--${warning.severity}`}
                    >
                      {warning.message}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {compatibility.downgradeNotes.length > 0 && (
              <div className="backup-recovery-card__notes">
                <h4>{t('Downgrade notes')}</h4>
                <ul className="backup-recovery-card__list">
                  {compatibility.downgradeNotes.map((note) => (
                    <li key={note.code}>{note.message}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          <div className="backup-recovery-card__panel">
            <div className="backup-recovery-card__panel-head">
              <h3>{t('Section inventory')}</h3>
              <span className="backup-recovery-card__counter">
                {t('{{included}} of {{total}} sections included', {
                  included: includedSectionsCount,
                  total: BACKUP_SECTIONS.length,
                })}
              </span>
            </div>
            <ul className="backup-recovery-card__sections">
              {BACKUP_SECTIONS.map((sectionKey) => {
                const entry = manifest.sections[sectionKey]
                const sizeText = formatByteSize(entry.bytes)
                return (
                  <li
                    key={sectionKey}
                    className="backup-recovery-card__section-item"
                    data-included={entry.included ? 'true' : 'false'}
                  >
                    <span className="backup-recovery-card__section-name">
                      {t(SECTION_LABELS[sectionKey])}
                    </span>
                    <span className="backup-recovery-card__section-detail">
                      {entry.included ? t('Included') : t('Not included')}
                      {entry.included && entry.count !== null && (
                        <> · {t('{{count}} items', { count: entry.count })}</>
                      )}
                      {entry.included && sizeText && <> · <bdi>{sizeText}</bdi></>}
                    </span>
                  </li>
                )
              })}
            </ul>
          </div>

          <div className="backup-recovery-card__panel">
            <div className="backup-recovery-card__panel-head">
              <h3>{t('Checksum verification')}</h3>
              {checksumResult ? (
                <span
                  className={`backup-recovery-card__badge backup-recovery-card__badge--${checksumResult.ok ? 'success' : 'danger'}`}
                  data-checksum-status={checksumResult.ok ? 'verified' : 'failed'}
                >
                  {checksumResult.ok ? t('All checksums verified') : t('Integrity issues found')}
                </span>
              ) : (
                <span className="backup-recovery-card__badge backup-recovery-card__badge--neutral">
                  {t('{{count}} files recorded', { count: expectedFileCount })}
                </span>
              )}
            </div>

            {checksumResult ? (
              <div className="backup-recovery-card__checksums">
                <dl className="backup-recovery-card__stats">
                  <div>
                    <dt>{t('Verified')}</dt>
                    <dd>{checksumResult.verifiedCount}</dd>
                  </div>
                  <div>
                    <dt>{t('Missing')}</dt>
                    <dd>{checksumResult.missingFiles.length}</dd>
                  </div>
                  <div>
                    <dt>{t('Mismatched')}</dt>
                    <dd>{checksumResult.mismatchedFiles.length}</dd>
                  </div>
                  <div>
                    <dt>{t('Extra')}</dt>
                    <dd>{checksumResult.extraFiles.length}</dd>
                  </div>
                </dl>

                {checksumResult.missingFiles.length > 0 && (
                  <div className="backup-recovery-card__issue-group">
                    <strong>{t('Missing files')}</strong>
                    <ul className="backup-recovery-card__list">
                      {checksumResult.missingFiles.map((file) => (
                        <li key={file}>
                          <bdi>{file}</bdi>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {checksumResult.mismatchedFiles.length > 0 && (
                  <div className="backup-recovery-card__issue-group">
                    <strong>{t('Mismatched files')}</strong>
                    <ul className="backup-recovery-card__list">
                      {checksumResult.mismatchedFiles.map((file) => (
                        <li key={file}>
                          <bdi>{file}</bdi>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {checksumResult.extraFiles.length > 0 && (
                  <div className="backup-recovery-card__issue-group">
                    <strong>{t('Unexpected extra files')}</strong>
                    <ul className="backup-recovery-card__list">
                      {checksumResult.extraFiles.map((file) => (
                        <li key={file}>
                          <bdi>{file}</bdi>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            ) : (
              <p className="backup-recovery-card__hint">
                {t('Manifest lists {{count}} SHA-256 file checksums. Provide local archive digests to verify file integrity.', {
                  count: expectedFileCount,
                })}
              </p>
            )}
          </div>
        </>
      )}

      {fingerprintInfo && (
        <div className="backup-recovery-card__panel backup-recovery-card__recovery">
          <div className="backup-recovery-card__panel-head">
            <h3>{t('Recovery fingerprint')}</h3>
            {fingerprintInfo.formatted && (
              <button
                type="button"
                className="backup-recovery-card__btn backup-recovery-card__btn--primary"
                onClick={handleCopyFingerprint}
              >
                {t('Copy fingerprint')}
              </button>
            )}
          </div>
          {fingerprintInfo.error ? (
            <p className="backup-recovery-card__alert backup-recovery-card__alert--danger" role="alert">
              {t('Invalid SHA-256 fingerprint input. Raw key material is not accepted.')}
            </p>
          ) : (
            <>
              <code
                dir="ltr"
                className="backup-recovery-card__fingerprint"
                aria-label={t('Formatted SHA-256 recovery fingerprint')}
              >
                {fingerprintInfo.formatted}
              </code>
              <p className="backup-recovery-card__hint">
                {fingerprintInfo.source === 'recovery'
                  ? t('SHA-256 recovery fingerprint only — contains no raw key material or passphrase.')
                  : t('Derived SHA-256 manifest fingerprint — contains no raw key material or passphrase.')}
              </p>
            </>
          )}
          <p className="backup-recovery-card__live" role="status" aria-live="polite">
            {copyStatus}
          </p>
        </div>
      )}
    </section>
  )
}
