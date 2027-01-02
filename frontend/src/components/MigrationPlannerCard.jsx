import { useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  MIGRATION_SOURCES,
  buildFolderMappingPreview,
  buildMigrationChecklist,
  estimateMigrationPlan,
  formatMigrationBytes,
  getDefaultSourceFolders,
  normalizeSourceType,
} from '../utils/migrationPlanner.js'
import './MigrationPlannerCard.css'

/**
 * 100% local email provider migration planner card for guvercin Settings and Onboarding.
 * Performs no network requests and reads no remote URLs.
 */
export default function MigrationPlannerCard({
  initialSource,
  files = [],
  sourceFolders,
  availableDiskBytes = null,
  onSourceChange,
  onChecklistChange,
  onStartLocalImport,
}) {
  const { t, i18n } = useTranslation()
  const baseId = useId()
  const locale = i18n?.resolvedLanguage || i18n?.language || 'en'
  const formatSize = (value) => formatMigrationBytes(value, locale)

  const plan = useMemo(
    () => estimateMigrationPlan(files, { availableDiskBytes }),
    [files, availableDiskBytes],
  )

  const defaultSource = initialSource
    ? normalizeSourceType(initialSource)
    : (plan.fileCount > 0 ? plan.detectedSource : 'gmail_takeout_mbox')

  const [manualSource, setManualSource] = useState(null)
  const activeSource = manualSource ?? defaultSource

  const [completedSteps, setCompletedSteps] = useState(() => new Set())

  const effectiveSourceFolders = useMemo(() => {
    if (Array.isArray(sourceFolders) && sourceFolders.length > 0) {
      return sourceFolders
    }
    return getDefaultSourceFolders(activeSource)
  }, [sourceFolders, activeSource])

  const folderMappings = useMemo(
    () => buildFolderMappingPreview(effectiveSourceFolders, activeSource),
    [effectiveSourceFolders, activeSource],
  )

  const checklist = useMemo(
    () => buildMigrationChecklist(activeSource),
    [activeSource],
  )

  const completedCount = checklist.filter((step) => completedSteps.has(step.id)).length

  function selectSource(nextSource) {
    const resolved = normalizeSourceType(nextSource)
    setManualSource(resolved)
    onSourceChange?.(resolved)
  }

  function toggleStep(stepId) {
    setCompletedSteps((prev) => {
      const next = new Set(prev)
      if (next.has(stepId)) {
        next.delete(stepId)
      } else {
        next.add(stepId)
      }
      onChecklistChange?.([...next])
      return next
    })
  }

  function renderWarningText(warning) {
    if (warning.code === 'oversized_mbox') {
      return t(
        '{{fileName}} exceeds 4 GiB ({{size}}). Split it locally by year or label for a smoother import into guvercin.',
        { fileName: warning.fileName, size: formatSize(warning.sizeBytes) },
      )
    }
    if (warning.code === 'unsupported_proprietary_format') {
      return t(
        '{{fileName}} uses a proprietary format ({{extension}}). Convert it locally to MBOX or EML before importing into guvercin.',
        { fileName: warning.fileName, extension: warning.extension },
      )
    }
    if (warning.code === 'insufficient_disk_headroom') {
      return t(
        'Free at least {{shortfall}} more local disk space to meet the 2.2x safe migration margin.',
        { shortfall: formatSize(warning.shortfallBytes) },
      )
    }
    if (warning.code === 'remote_url_ignored') {
      return t('Remote URLs are ignored. guvercin migration runs 100% locally.')
    }
    return t(warning.message)
  }

  function getHeadroomBadgeText() {
    if (plan.headroomStatus === 'ok') {
      if (plan.totalBytes === 0) {
        return t('Disk headroom ready ({{available}} free locally)', {
          available: formatSize(plan.availableDiskBytes),
        })
      }
      return t('Disk headroom OK ({{required}} needed, {{available}} free)', {
        required: formatSize(plan.requiredHeadroomBytes),
        available: formatSize(plan.availableDiskBytes),
      })
    }
    if (plan.headroomStatus === 'insufficient') {
      return t('Insufficient disk headroom ({{shortfall}} short of 2.2x margin)', {
        shortfall: formatSize(plan.shortfallBytes),
      })
    }
    if (plan.totalBytes > 0) {
      return t('2.2x disk headroom required ({{required}})', {
        required: formatSize(plan.requiredHeadroomBytes),
      })
    }
    return t('2.2x local disk headroom recommended')
  }

  return (
    <section className="migration-planner" aria-labelledby={`${baseId}-title`}>
      <header className="migration-planner__header">
        <div className="migration-planner__heading-group">
          <h2 id={`${baseId}-title`}>{t('Local email migration planner')}</h2>
          <p className="migration-planner__subtitle">
            {t('Plan your move to guvercin with zero cloud uploads. Everything stays on this device.')}
          </p>
        </div>
        <span className="migration-planner__local-badge">
          {t('100% local')}
        </span>
      </header>

      <div className="migration-planner__section">
        <h3 id={`${baseId}-sources-label`}>{t('Email provider source')}</h3>
        <div
          className="migration-planner__sources"
          role="group"
          aria-labelledby={`${baseId}-sources-label`}
        >
          {MIGRATION_SOURCES.map((source) => {
            const isSelected = activeSource === source.id
            return (
              <button
                key={source.id}
                type="button"
                className={`migration-planner__pill${isSelected ? ' migration-planner__pill--active' : ''}`}
                aria-pressed={isSelected}
                onClick={() => selectSource(source.id)}
              >
                {t(source.label)}
              </button>
            )
          })}
        </div>
      </div>

      <div className="migration-planner__summary">
        <div className="migration-planner__summary-head">
          <h3>{t('Local storage & headroom check')}</h3>
          <span
            className={`migration-planner__headroom-badge migration-planner__headroom-badge--${plan.headroomStatus}`}
            role="status"
            aria-live="polite"
            data-headroom-status={plan.headroomStatus}
          >
            {getHeadroomBadgeText()}
          </span>
        </div>

        <dl className="migration-planner__metrics">
          <div>
            <dt>{t('Archive size')}</dt>
            <dd><bdi>{formatSize(plan.totalBytes)}</bdi></dd>
          </div>
          <div>
            <dt>{t('Estimated messages')}</dt>
            <dd><bdi>{plan.estimatedMessages.toLocaleString(locale)}</bdi></dd>
          </div>
          <div>
            <dt>{t('Required headroom (2.2x)')}</dt>
            <dd><bdi>{formatSize(plan.requiredHeadroomBytes)}</bdi></dd>
          </div>
          <div>
            <dt>{t('Available disk space')}</dt>
            <dd>
              <bdi>
                {plan.availableDiskBytes === null
                  ? t('Not checked')
                  : formatSize(plan.availableDiskBytes)}
              </bdi>
            </dd>
          </div>
        </dl>

        {plan.warnings.length > 0 && (
          <ul
            className="migration-planner__warnings"
            aria-label={t('Migration warnings')}
          >
            {plan.warnings.map((warning, index) => (
              <li
                key={`${warning.code}-${warning.fileName || index}`}
                className={`migration-planner__warning migration-planner__warning--${warning.severity}`}
                role={warning.severity === 'error' ? 'alert' : 'status'}
              >
                <bdi>{renderWarningText(warning)}</bdi>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="migration-planner__section">
        <div className="migration-planner__section-head">
          <h3 id={`${baseId}-mapping-title`}>{t('Folder mapping preview')}</h3>
          <span className="migration-planner__count">
            {t('{{count}} folders', { count: folderMappings.length })}
          </span>
        </div>
        <div className="migration-planner__table-wrap">
          <table className="migration-planner__table" aria-labelledby={`${baseId}-mapping-title`}>
            <thead>
              <tr>
                <th scope="col">{t('Source folder')}</th>
                <th scope="col">{t('guvercin folder')}</th>
                <th scope="col">{t('Mapping')}</th>
              </tr>
            </thead>
            <tbody>
              {folderMappings.map((row) => (
                <tr key={row.sourceFolder}>
                  <td><bdi>{row.sourceFolder}</bdi></td>
                  <td><strong><bdi>{row.targetFolder}</bdi></strong></td>
                  <td>
                    <span
                      className={`migration-planner__map-tag migration-planner__map-tag--${row.mappingType}`}
                    >
                      {row.isCanonical ? t('Canonical') : t('Custom label')}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="migration-planner__section">
        <div className="migration-planner__section-head">
          <h3 id={`${baseId}-checklist-title`}>{t('Zero-cloud migration checklist')}</h3>
          <span className="migration-planner__count" role="status" aria-live="polite">
            {t('{{done}} of {{total}} complete', { done: completedCount, total: checklist.length })}
          </span>
        </div>
        <ol className="migration-planner__checklist" aria-labelledby={`${baseId}-checklist-title`}>
          {checklist.map((step) => {
            const checked = completedSteps.has(step.id)
            const checkboxId = `${baseId}-step-${step.id}`
            return (
              <li
                key={step.id}
                className={`migration-planner__step${checked ? ' migration-planner__step--done' : ''}`}
              >
                <label className="migration-planner__step-label" htmlFor={checkboxId}>
                  <input
                    id={checkboxId}
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleStep(step.id)}
                  />
                  <span className="migration-planner__step-body">
                    <span className="migration-planner__step-title">
                      {t('{{order}}. {{title}}', { order: step.order, title: t(step.title) })}
                    </span>
                    <span className="migration-planner__step-desc">
                      {t(step.description)}
                    </span>
                  </span>
                </label>
              </li>
            )
          })}
        </ol>
      </div>

      {onStartLocalImport && (
        <div className="migration-planner__actions">
          <button
            type="button"
            className="migration-planner__primary-btn"
            disabled={plan.hasBlockingError}
            onClick={() => onStartLocalImport({
              sourceType: activeSource,
              plan,
              folderMappings,
              completedSteps: [...completedSteps],
            })}
          >
            {t('Start local import into guvercin')}
          </button>
        </div>
      )}
    </section>
  )
}
