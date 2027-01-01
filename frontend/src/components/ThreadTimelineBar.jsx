import { useCallback, useId, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import {
  buildThreadTimeline,
  findNextUnreadMessageId,
  summarizeThreadParticipants,
} from '../utils/threadTimeline.js'
import './ThreadTimelineBar.css'

function formatShortTimestamp(timestampMs, locale) {
  if (timestampMs === null || timestampMs === undefined) return ''
  try {
    return new Date(timestampMs).toLocaleString(locale || undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return ''
  }
}

function formatGapText(node, t) {
  if (node.gapDivider === 'week') {
    return t('{{days}}d gap', { days: Math.max(7, node.gapDays) })
  }
  if (node.gapDivider === 'day') {
    if (node.gapDays >= 2) {
      return t('{{days}}d gap', { days: node.gapDays })
    }
    return t('{{hours}}h gap', { hours: Math.max(24, node.gapHours) })
  }
  return ''
}

/**
 * Compact, accessible horizontal or vertical conversation timeline scrubber
 * powered 100% locally by threadTimeline helpers for guvercin.
 */
export default function ThreadTimelineBar({
  messages = [],
  timeline: providedTimeline = null,
  activeMessageId = null,
  onSelectMessage,
  orientation = 'horizontal',
  showQuotedRatio = true,
  className = '',
}) {
  const { t, i18n } = useTranslation()
  const locale = i18n?.resolvedLanguage || i18n?.language
  const headingId = useId()
  const nodeRefs = useRef([])

  const timeline = useMemo(
    () => providedTimeline || buildThreadTimeline(messages),
    [providedTimeline, messages],
  )
  const participants = useMemo(
    () => summarizeThreadParticipants(timeline),
    [timeline],
  )

  const nodes = useMemo(() => timeline?.nodes ?? [], [timeline])
  const stats = timeline?.stats ?? {
    totalMessages: nodes.length,
    participantCount: participants.length,
    unreadCount: 0,
    starredCount: 0,
    totalAttachments: 0,
    quotedRatio: 0,
    totalLines: 0,
  }

  const normalizedOrientation = orientation === 'vertical' ? 'vertical' : 'horizontal'
  const activeKey = activeMessageId != null && activeMessageId !== '' ? String(activeMessageId) : null
  const activeIndex = useMemo(() => {
    if (activeKey === null) return -1
    return nodes.findIndex((node) => String(node.id) === activeKey)
  }, [nodes, activeKey])

  const focusableIndex = activeIndex >= 0 ? activeIndex : 0

  const selectByIndex = useCallback((nextIndex, { focus = false } = {}) => {
    if (nextIndex < 0 || nextIndex >= nodes.length) return
    const target = nodes[nextIndex]
    if (!target) return
    if (focus) {
      nodeRefs.current[nextIndex]?.focus()
    }
    onSelectMessage?.(target.id, target)
  }, [nodes, onSelectMessage])

  const handleNodeKeyDown = useCallback((event, index) => {
    if (nodes.length === 0) return
    let nextIndex = null
    if (event.key === 'ArrowRight' || (normalizedOrientation === 'vertical' && event.key === 'ArrowDown')) {
      nextIndex = Math.min(nodes.length - 1, index + 1)
    } else if (event.key === 'ArrowLeft' || (normalizedOrientation === 'vertical' && event.key === 'ArrowUp')) {
      nextIndex = Math.max(0, index - 1)
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = nodes.length - 1
    }

    if (nextIndex === null) return
    event.preventDefault()
    event.stopPropagation()
    if (nextIndex !== index) {
      selectByIndex(nextIndex, { focus: true })
    }
  }, [nodes.length, normalizedOrientation, selectByIndex])

  const handleJumpNextUnread = useCallback(() => {
    const nextUnreadId = findNextUnreadMessageId(timeline, activeKey)
    if (nextUnreadId === null) return
    const targetIndex = nodes.findIndex((node) => String(node.id) === String(nextUnreadId))
    if (targetIndex >= 0) {
      selectByIndex(targetIndex, { focus: true })
    }
  }, [timeline, activeKey, nodes, selectByIndex])

  if (nodes.length === 0) return null

  const participantCountLabel = stats.participantCount === 1
    ? t('1 participant')
    : t('{{count}} participants', { count: stats.participantCount })
  const messageCountLabel = stats.totalMessages === 1
    ? t('1 message')
    : t('{{count}} messages', { count: stats.totalMessages })
  const nextUnreadAvailable = stats.unreadCount > 0

  const rootClasses = [
    'thread-timeline',
    `thread-timeline--${normalizedOrientation}`,
    className,
  ].filter(Boolean).join(' ')

  return (
    <nav
      className={rootClasses}
      aria-labelledby={headingId}
      data-orientation={normalizedOrientation}
      data-html2canvas-ignore="true"
    >
      <div className="thread-timeline__summary">
        <span id={headingId} className="thread-timeline__sr-only">
          {t('Thread timeline')} — {t('Calculated locally in guvercin')}
        </span>

        <div className="thread-timeline__meta" title={t('Calculated locally in guvercin')}>
          <span className="thread-timeline__participants" data-testid="timeline-participant-count">
            <span className="thread-timeline__avatars" aria-hidden="true">
              {participants.slice(0, 4).map((participant) => (
                <span
                  key={participant.key}
                  className={`thread-timeline__mini-avatar thread-timeline__mini-avatar--${participant.tone}`}
                >
                  {participant.initials}
                </span>
              ))}
            </span>
            <span className="thread-timeline__count">{participantCountLabel}</span>
          </span>

          <span className="thread-timeline__sep" aria-hidden="true">·</span>
          <span className="thread-timeline__count thread-timeline__count--muted">
            {messageCountLabel}
          </span>

          {showQuotedRatio && stats.totalLines > 0 && (
            <>
              <span className="thread-timeline__sep" aria-hidden="true">·</span>
              <span className="thread-timeline__metric" data-testid="timeline-quoted-ratio">
                {t('{{ratio}}% quoted', { ratio: stats.quotedRatio })}
              </span>
            </>
          )}
        </div>

        <button
          type="button"
          className="thread-timeline__jump-unread"
          disabled={!nextUnreadAvailable}
          onClick={handleJumpNextUnread}
          aria-label={
            nextUnreadAvailable
              ? t('Jump to next unread ({{count}} unread)', { count: stats.unreadCount })
              : t('No unread messages')
          }
        >
          <span className="thread-timeline__jump-label">{t('Jump to next unread')}</span>
          {nextUnreadAvailable && (
            <span className="thread-timeline__unread-badge" aria-hidden="true">
              {stats.unreadCount}
            </span>
          )}
        </button>
      </div>

      <ol
        className="thread-timeline__track"
        aria-label={t('Conversation messages')}
        data-orientation={normalizedOrientation}
      >
        {nodes.map((node, index) => {
          const isActive = activeKey !== null && String(node.id) === activeKey
          const shortDate = formatShortTimestamp(node.timestampMs, locale)
          const gapText = node.gapDivider ? formatGapText(node, t) : ''
          const statusParts = [
            node.sender.displayName,
            shortDate,
            node.isUnread ? t('Unread') : '',
            node.isStarred ? t('Starred') : '',
            node.hasAttachments
              ? (node.attachmentCount === 1
                ? t('1 attachment')
                : t('{{count}} attachments', { count: node.attachmentCount }))
              : '',
          ].filter(Boolean)

          const nodeButtonClasses = [
            'thread-timeline__node',
            `thread-timeline__node--${node.sender.tone}`,
            isActive ? 'is-active' : '',
            node.isUnread ? 'is-unread' : '',
            node.isStarred ? 'is-starred' : '',
            node.hasAttachments ? 'has-attachments' : '',
          ].filter(Boolean).join(' ')

          return (
            <li key={node.id} className="thread-timeline__item">
              {node.gapDivider && (
                <span
                  className={`thread-timeline__gap thread-timeline__gap--${node.gapDivider}`}
                  role="separator"
                  aria-orientation={normalizedOrientation === 'vertical' ? 'horizontal' : 'vertical'}
                  aria-label={
                    node.gapDivider === 'week'
                      ? t('Time gap over 7 days: {{label}}', { label: gapText })
                      : t('Time gap over 24 hours: {{label}}', { label: gapText })
                  }
                  data-gap-divider={node.gapDivider}
                >
                  <span className="thread-timeline__gap-label">{gapText}</span>
                </span>
              )}

              <button
                ref={(el) => { nodeRefs.current[index] = el }}
                type="button"
                className={nodeButtonClasses}
                tabIndex={index === focusableIndex ? 0 : -1}
                aria-current={isActive ? 'step' : undefined}
                aria-label={statusParts.join(', ')}
                title={statusParts.join(' · ')}
                data-message-id={node.id}
                onClick={() => selectByIndex(index)}
                onKeyDown={(event) => handleNodeKeyDown(event, index)}
              >
                <span className="thread-timeline__initials" aria-hidden="true">
                  {node.sender.initials}
                </span>

                {normalizedOrientation === 'vertical' && (
                  <span className="thread-timeline__node-text">
                    <bdi className="thread-timeline__node-sender">{node.sender.displayName}</bdi>
                    {shortDate && (
                      <time
                        className="thread-timeline__node-time"
                        dateTime={node.dateIso || undefined}
                      >
                        {shortDate}
                      </time>
                    )}
                  </span>
                )}

                {(node.isUnread || node.hasAttachments || node.isStarred) && (
                  <span className="thread-timeline__dots" aria-hidden="true">
                    {node.isUnread && (
                      <span
                        className="thread-timeline__dot thread-timeline__dot--unread"
                        data-marker="unread"
                      />
                    )}
                    {node.hasAttachments && (
                      <span
                        className="thread-timeline__dot thread-timeline__dot--attachment"
                        data-marker="attachment"
                      />
                    )}
                    {node.isStarred && (
                      <span
                        className="thread-timeline__dot thread-timeline__dot--star"
                        data-marker="star"
                      />
                    )}
                  </span>
                )}
              </button>
            </li>
          )
        })}
      </ol>
    </nav>
  )
}
