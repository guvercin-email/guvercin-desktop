import { useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { supportedTimeZone } from '../utils/calendarTimeZone.js'
import {
  buildItipReplyIcs,
  detectCalendarConflicts,
  parseIcsInvite,
} from '../utils/icsInviteInspector.js'
import './IcsInviteCard.css'

const RESPONSE_OPTIONS = [
  { partstat: 'ACCEPTED', labelKey: 'Accept', statusKey: 'Accepted', modifier: 'accept' },
  { partstat: 'TENTATIVE', labelKey: 'Tentative', statusKey: 'Tentative', modifier: 'tentative' },
  { partstat: 'DECLINED', labelKey: 'Decline', statusKey: 'Declined', modifier: 'decline' },
]

const PARTSTAT_LABELS = {
  ACCEPTED: 'Accepted',
  TENTATIVE: 'Tentative',
  DECLINED: 'Declined',
  'NEEDS-ACTION': 'Pending',
  DELEGATED: 'Delegated',
}

const METHOD_BADGES = {
  REQUEST: 'Calendar invitation',
  CANCEL: 'Cancelled event',
  REPLY: 'Invitation reply',
  PUBLISH: 'Calendar event',
}

function createFormatter(language, options) {
  try {
    return new Intl.DateTimeFormat(language || undefined, options)
  } catch {
    return new Intl.DateTimeFormat(undefined, options)
  }
}

function formatInviteTimeRange(invite, language, t) {
  if (!invite || !Number.isFinite(invite.startMs)) return ''
  const zone = invite.timeZone && supportedTimeZone(invite.timeZone) ? invite.timeZone : undefined
  const start = new Date(invite.startMs)
  const end = Number.isFinite(invite.endMs) ? new Date(invite.endMs) : start

  if (invite.allDay) {
    const dateFmt = createFormatter(language, { dateStyle: 'medium' })
    const dayMs = 24 * 60 * 60 * 1000
    const inclusiveEnd = end.getTime() - start.getTime() > dayMs
      ? new Date(end.getTime() - dayMs)
      : start
    const startLabel = dateFmt.format(start)
    const endLabel = dateFmt.format(inclusiveEnd)
    return startLabel === endLabel
      ? `${startLabel} · ${t('All day')}`
      : `${startLabel} – ${endLabel} · ${t('All day')}`
  }

  const dateOpts = { dateStyle: 'medium', ...(zone ? { timeZone: zone } : {}) }
  const timeOpts = { timeStyle: 'short', ...(zone ? { timeZone: zone } : {}) }
  const dateFmt = createFormatter(language, dateOpts)
  const timeFmt = createFormatter(language, timeOpts)

  const startDay = dateFmt.format(start)
  const endDay = dateFmt.format(end)
  const startTime = timeFmt.format(start)
  const endTime = timeFmt.format(end)

  if (end.getTime() <= start.getTime()) {
    return `${startDay} · ${startTime}`
  }
  if (startDay === endDay) {
    return `${startDay} · ${startTime} – ${endTime}`
  }
  return `${startDay}, ${startTime} – ${endDay}, ${endTime}`
}

function summarizeAttendeeCounts(attendees, t) {
  const counts = { ACCEPTED: 0, TENTATIVE: 0, DECLINED: 0, PENDING: 0 }
  for (const attendee of attendees) {
    if (attendee.partstat === 'ACCEPTED') counts.ACCEPTED += 1
    else if (attendee.partstat === 'TENTATIVE') counts.TENTATIVE += 1
    else if (attendee.partstat === 'DECLINED') counts.DECLINED += 1
    else counts.PENDING += 1
  }
  const parts = []
  if (counts.ACCEPTED > 0) parts.push(t('{{count}} accepted', { count: counts.ACCEPTED }))
  if (counts.TENTATIVE > 0) parts.push(t('{{count}} tentative', { count: counts.TENTATIVE }))
  if (counts.DECLINED > 0) parts.push(t('{{count}} declined', { count: counts.DECLINED }))
  if (counts.PENDING > 0) parts.push(t('{{count}} pending', { count: counts.PENDING }))
  return parts.join(', ')
}

export default function IcsInviteCard({
  icsText = '',
  invite: inviteProp = null,
  existingEvents = [],
  attendeeEmail = '',
  attendeeName = '',
  currentPartstat = '',
  onRespond = null,
  onOpenMeetingLink = null,
  disabled = false,
  now = null,
}) {
  const { t, i18n } = useTranslation()
  const titleId = useId()

  const invite = useMemo(() => {
    if (inviteProp && typeof inviteProp === 'object') return inviteProp
    return parseIcsInvite(icsText)
  }, [inviteProp, icsText])

  const inviteIdentity = `${invite?.uid || ''}|${invite?.sequence ?? 0}|${invite?.method || ''}`
  const [responseState, setResponseState] = useState({
    identity: inviteIdentity,
    selected: '',
    statusMessage: '',
    errorMessage: '',
  })
  const [busy, setBusy] = useState(false)

  const conflicts = useMemo(
    () => (invite ? detectCalendarConflicts(invite, existingEvents) : null),
    [invite, existingEvents],
  )

  if (!invite) return null

  const scopedState = responseState.identity === inviteIdentity
    ? responseState
    : { identity: inviteIdentity, selected: '', statusMessage: '', errorMessage: '' }

  const normalizedEmail = String(attendeeEmail || '').trim().toLowerCase()
  const matchedAttendee = normalizedEmail
    ? invite.attendees.find((a) => a.email.toLowerCase() === normalizedEmail)
    : null

  const initialPartstat = String(
    currentPartstat || (matchedAttendee && ['ACCEPTED', 'TENTATIVE', 'DECLINED'].includes(matchedAttendee.partstat) ? matchedAttendee.partstat : ''),
  ).toUpperCase()
  const activePartstat = scopedState.selected || initialPartstat

  const isCancelled = Boolean(invite.isCancelled || invite.method === 'CANCEL' || invite.status === 'CANCELLED')
  const showResponseActions = !isCancelled && invite.method !== 'REPLY'
  const methodBadgeText = isCancelled
    ? t('Cancelled event')
    : t(METHOD_BADGES[invite.method] || 'Calendar invitation')

  const timeRangeLabel = formatInviteTimeRange(invite, i18n?.language, t)
  const organizerDisplay = invite.organizer
    ? (invite.organizer.cn && invite.organizer.email
        ? `${invite.organizer.cn} (${invite.organizer.email})`
        : invite.organizer.cn || invite.organizer.email)
    : ''
  const attendeeBreakdown = invite.attendees.length > 0
    ? summarizeAttendeeCounts(invite.attendees, t)
    : ''

  async function handleResponse(option) {
    if (disabled || busy || isCancelled) return
    const replyEmail = String(attendeeEmail || '').trim()
    const replyName = String(attendeeName || matchedAttendee?.cn || '').trim()

    let replyIcs = null
    if (replyEmail && invite.uid) {
      try {
        replyIcs = buildItipReplyIcs(
          invite,
          replyEmail,
          option.partstat,
          replyName,
          now instanceof Date ? { now } : undefined,
        )
      } catch {
        replyIcs = null
      }
    }

    if (!onRespond) {
      setResponseState({
        identity: inviteIdentity,
        selected: option.partstat,
        statusMessage: t('Response set to {{status}}.', { status: t(option.statusKey) }),
        errorMessage: '',
      })
      return
    }

    setBusy(true)
    setResponseState((prev) => ({
      ...(prev.identity === inviteIdentity ? prev : { identity: inviteIdentity, selected: '' }),
      statusMessage: '',
      errorMessage: '',
    }))
    try {
      await onRespond({
        partstat: option.partstat,
        replyIcs,
        invite,
      })
      setResponseState({
        identity: inviteIdentity,
        selected: option.partstat,
        statusMessage: t('Response set to {{status}}.', { status: t(option.statusKey) }),
        errorMessage: '',
      })
    } catch {
      setResponseState((prev) => ({
        ...(prev.identity === inviteIdentity ? prev : { identity: inviteIdentity, selected: '' }),
        statusMessage: '',
        errorMessage: t('Could not record your response.'),
      }))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section
      className={`ics-invite-card${isCancelled ? ' ics-invite-card--cancelled' : ''}`}
      aria-labelledby={titleId}
    >
      <header className="ics-invite-card__header">
        <div className="ics-invite-card__badges">
          <span
            className={`ics-invite-card__badge${isCancelled ? ' ics-invite-card__badge--cancelled' : ''}`}
          >
            {methodBadgeText}
          </span>
          {invite.recurrence && (
            <span
              className="ics-invite-card__badge ics-invite-card__badge--recurrence"
              aria-label={t('Recurrence: {{summary}}', { summary: invite.recurrence.summary })}
            >
              {invite.recurrence.summary}
            </span>
          )}
        </div>
        <h3 id={titleId} className="ics-invite-card__title">
          <bdi dir="auto">{invite.summary || t('Untitled event')}</bdi>
        </h3>
      </header>

      <dl className="ics-invite-card__meta">
        {timeRangeLabel && (
          <div className="ics-invite-card__row">
            <dt>{t('When')}</dt>
            <dd className="ics-invite-card__time">
              <span>{timeRangeLabel}</span>
              {invite.timeZone && !invite.allDay && (
                <span className="ics-invite-card__tz" dir="ltr">{invite.timeZone}</span>
              )}
            </dd>
          </div>
        )}

        {invite.location && (
          <div className="ics-invite-card__row">
            <dt>{t('Location')}</dt>
            <dd>
              <bdi dir="auto">{invite.location}</bdi>
            </dd>
          </div>
        )}

        {invite.meetingLinks?.length > 0 && (
          <div className="ics-invite-card__row">
            <dt>{t('Meeting link')}</dt>
            <dd className="ics-invite-card__links">
              {invite.meetingLinks.map((link) => (
                onOpenMeetingLink ? (
                  <button
                    key={link.url}
                    type="button"
                    className="ics-invite-card__meeting-link"
                    onClick={() => onOpenMeetingLink(link)}
                  >
                    <span>{link.label}</span>
                    <span className="ics-invite-card__meeting-host" dir="ltr">{link.host}</span>
                  </button>
                ) : (
                  <a
                    key={link.url}
                    className="ics-invite-card__meeting-link"
                    href={link.url}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <span>{link.label}</span>
                    <span className="ics-invite-card__meeting-host" dir="ltr">{link.host}</span>
                  </a>
                )
              ))}
            </dd>
          </div>
        )}

        {organizerDisplay && (
          <div className="ics-invite-card__row">
            <dt>{t('Organizer')}</dt>
            <dd>
              <bdi dir="auto">{organizerDisplay}</bdi>
            </dd>
          </div>
        )}

        {invite.attendees?.length > 0 && (
          <div className="ics-invite-card__row">
            <dt>{t('Attendees')}</dt>
            <dd>
              <details className="ics-invite-card__attendees">
                <summary className="ics-invite-card__attendees-summary">
                  <span>
                    {invite.attendees.length === 1
                      ? t('1 attendee')
                      : t('{{count}} attendees', { count: invite.attendees.length })}
                  </span>
                  {attendeeBreakdown && (
                    <span className="ics-invite-card__attendees-counts">({attendeeBreakdown})</span>
                  )}
                </summary>
                <ul className="ics-invite-card__attendee-list">
                  {invite.attendees.map((attendee) => (
                    <li key={attendee.email} className="ics-invite-card__attendee-item">
                      <bdi dir="auto" className="ics-invite-card__attendee-name">
                        {attendee.cn ? `${attendee.cn} (${attendee.email})` : attendee.email}
                      </bdi>
                      <span
                        className={`ics-invite-card__partstat ics-invite-card__partstat--${attendee.partstat.toLowerCase()}`}
                      >
                        {t(PARTSTAT_LABELS[attendee.partstat] || attendee.partstat)}
                      </span>
                    </li>
                  ))}
                </ul>
              </details>
            </dd>
          </div>
        )}
      </dl>

      {conflicts?.hasConflicts && (
        <div className="ics-invite-card__conflict ics-invite-card__conflict--overlap" role="alert">
          <strong className="ics-invite-card__conflict-title">
            {conflicts.overlaps.length === 1
              ? t('Conflicts with 1 local calendar event')
              : t('Conflicts with {{count}} local calendar events', { count: conflicts.overlaps.length })}
          </strong>
          <ul className="ics-invite-card__conflict-list">
            {conflicts.overlaps.map((item, idx) => (
              <li key={item.uid || `${item.startMs}-${idx}`}>
                <bdi dir="auto">{item.title || t('Untitled event')}</bdi>
                <span className="ics-invite-card__conflict-detail">
                  {t('{{minutes}} min overlap', { minutes: item.overlapMinutes })}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {conflicts?.hasAdjacent && (
        <div className="ics-invite-card__conflict ics-invite-card__conflict--adjacent" role="status">
          <strong className="ics-invite-card__conflict-title">
            {t('Back-to-back with your local calendar')}
          </strong>
          <ul className="ics-invite-card__conflict-list">
            {conflicts.adjacent.map((item, idx) => (
              <li key={item.uid || `${item.startMs}-${idx}`}>
                <bdi dir="auto">{item.title || t('Untitled event')}</bdi>
                <span className="ics-invite-card__conflict-detail">
                  {item.gapMinutes === 0
                    ? t('Back-to-back')
                    : item.relation === 'before'
                      ? t('Ends {{minutes}} min before', { minutes: item.gapMinutes })
                      : t('Starts {{minutes}} min after', { minutes: item.gapMinutes })}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {showResponseActions && (
        <div
          className="ics-invite-card__actions"
          role="group"
          aria-label={t('Respond to invitation')}
          aria-busy={busy ? 'true' : undefined}
        >
          {RESPONSE_OPTIONS.map((option) => {
            const pressed = activePartstat === option.partstat
            return (
              <button
                key={option.partstat}
                type="button"
                className={`ics-invite-card__btn ics-invite-card__btn--${option.modifier}${pressed ? ' is-selected' : ''}`}
                aria-pressed={pressed}
                disabled={disabled || busy}
                onClick={() => void handleResponse(option)}
              >
                {t(option.labelKey)}
              </button>
            )
          })}
        </div>
      )}

      {scopedState.statusMessage && (
        <p className="ics-invite-card__status" role="status">{scopedState.statusMessage}</p>
      )}
      {scopedState.errorMessage && (
        <p className="ics-invite-card__error" role="alert">{scopedState.errorMessage}</p>
      )}

      <p className="ics-invite-card__footer">
        {t('Inspected locally in guvercin — no network requests.')}
      </p>
    </section>
  )
}
