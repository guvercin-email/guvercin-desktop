import './EmptyState.css'

export default function EmptyState({
  icon = null,
  title = '',
  description = '',
  action = null,
  actionLabel = '',
  onAction = null,
  align = 'center',
  compact = false,
  variant = 'default',
  className = '',
  children = null,
}) {
  const classes = [
    'gv-empty-state',
    align === 'start' ? 'gv-empty-state--start' : '',
    compact ? 'gv-empty-state--compact' : '',
    variant === 'error' ? 'gv-empty-state--error' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ')

  const role = variant === 'error' ? 'alert' : 'status'

  return (
    <div className={classes} role={role}>
      {icon ? (
        <div className="gv-empty-state__icon" aria-hidden="true">
          {icon}
        </div>
      ) : null}

      <div className="gv-empty-state__body">
        {title ? <h3 className="gv-empty-state__title">{title}</h3> : null}
        {description ? <p className="gv-empty-state__description">{description}</p> : null}
        {children}
      </div>

      {action || (actionLabel && typeof onAction === 'function') ? (
        <div className="gv-empty-state__actions">
          {action || (
            <button
              type="button"
              className="gv-empty-state__btn"
              onClick={onAction}
            >
              {actionLabel}
            </button>
          )}
        </div>
      ) : null}
    </div>
  )
}
