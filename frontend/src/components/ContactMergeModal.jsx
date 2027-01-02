import { useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  contactCard, contactFullName, detectDuplicateGroups, mergeContactsLosslessly,
} from '../utils/contactDedupe.js'
import { createFocusTrap } from '../utils/focusTrap.js'
import './ContactMergeModal.css'

function formatEntry(entry) {
  if (!entry || typeof entry !== 'object') return entry
  const address = [entry.poBox, entry.street, entry.city, entry.state, entry.postalCode, entry.country]
    .filter(Boolean).join(', ')
  const value = entry.value ?? entry.name ?? entry.list_id ?? entry.id ?? address
  return value && entry.label ? `${value} (${entry.label})` : value
}

function ContactFields({ card }) {
  const { t } = useTranslation()
  const org = card.organization
  const fullName = contactFullName(card)
  const fields = [
    [t('Full name'), [card.displayName && card.displayName !== fullName ? fullName : '']],
    [t('Nickname'), [card.name?.nickname]],
    [t('Email'), card.emails],
    [t('Phone'), card.phones],
    [t('Address'), card.addresses],
    [t('Instant messaging'), card.im],
    [t('Website'), card.websites],
    [t('Lists'), [...(card.categories ?? []), ...(card.lists ?? [])]],
    [t('Tags'), card.tags],
    [t('Company'), [org?.company]],
    [t('Department'), [org?.department]],
    [t('Job title'), [org?.jobTitle]],
    [t('Office'), [org?.office]],
    [t('Profession'), [org?.profession]],
    [t('Manager'), [org?.managerName]],
    [t('Assistant'), [org?.assistantName]],
    [t('Birthday'), [card.personal?.birthday]],
    [t('Anniversary'), [card.personal?.anniversary]],
    [t('Spouse'), [card.personal?.spouse]],
    [t('Notes'), [card.personal?.notes, card.notes]],
    [t('Favorite'), [card.isFavorite || card.favorite ? t('Yes') : '']],
    [t('Photo'), [card.photo ? t('Included') : '']],
  ]
  return (
    <dl className="contact-merge__fields">
      {fields.map(([label, entries], index) => {
        if (!Array.isArray(entries)) return null
        const values = entries.map(formatEntry).filter(Boolean)
        return values.length ? (
          <div key={index}>
            <dt>{label}</dt>
            {values.map((value, i) => <dd key={i}><bdi>{value}</bdi></dd>)}
          </div>
        ) : null
      })}
    </dl>
  )
}

function MergeGroup({ group, onMerge, onIgnore, onDone }) {
  const { t } = useTranslation()
  const id = useId()
  const [selected, setSelected] = useState(0)
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const { contacts, reasons } = group
  const primary = contacts[selected]
  const { merged, duplicates } = useMemo(() => {
    const duplicates = contacts.filter((_, i) => i !== selected)
    return { merged: mergeContactsLosslessly(contacts[selected], duplicates), duplicates }
  }, [contacts, selected])
  const labels = { email: t('Same email'), phone: t('Same phone'), name: t('Same name') }
  const name = (card) => card.displayName?.trim() || contactFullName(card) || t('(no name)')

  async function merge() {
    if (pending || !onMerge) return
    setPending(true)
    setFailed(false)
    try {
      await onMerge(merged, duplicates)
      onDone()
    } catch {
      setFailed(true)
      setPending(false)
    }
  }

  return (
    <article className="contact-merge__group" aria-labelledby={id}>
      <div className="contact-merge__heading">
        <h3 id={id}><bdi>{name(contactCard(primary))}</bdi></h3>
        {reasons.map((reason) => <span key={reason}>{labels[reason]}</span>)}
      </div>
      <div className="contact-merge__comparison">
        <fieldset disabled={pending}>
          <legend>{t('Choose the primary contact')}</legend>
          {contacts.map((record, i) => (
            <div className="contact-merge__original" key={i}>
              <label>
                <input type="radio" name={id} checked={selected === i} onChange={() => setSelected(i)} />
                <span>{i + 1}. <bdi>{name(contactCard(record))}</bdi></span>
              </label>
              <ContactFields card={contactCard(record)} />
            </div>
          ))}
        </fieldset>
        <section className="contact-merge__preview" aria-labelledby={id + '-preview'}>
          <h4 id={id + '-preview'}>{t('Merged contact')}</h4>
          <strong aria-live="polite"><bdi>{name(contactCard(merged))}</bdi></strong>
          <ContactFields card={contactCard(merged)} />
        </section>
      </div>
      {failed && <p role="alert">{t('Could not merge contacts. Try again.')}</p>}
      <div className="contact-merge__actions">
        <button type="button" disabled={pending} onClick={() => {
          onIgnore?.(contacts)
          onDone()
        }}>{t('Ignore')}</button>
        <button type="button" className="contact-merge__merge" disabled={!onMerge}
          aria-disabled={pending} onClick={merge}>
          {pending ? t('Merging…') : t('Merge group')}
        </button>
      </div>
    </article>
  )
}

// Keep decisions for this opening only, even if the parent refreshes its rows.
function groupKey({ contacts }) {
  return JSON.stringify(contacts.map((record) => record.id ?? (contactCard(record).uid || record)))
}

function ContactMergeDialog({ contacts, onMerge, onIgnore, onClose }) {
  const { t } = useTranslation()
  const titleId = useId()
  const dialogRef = useRef(null)
  const closeRef = useRef(null)
  const [done, setDone] = useState(() => new Set())
  const groups = useMemo(() => detectDuplicateGroups(contacts)
    .map((group) => ({ ...group, key: groupKey(group) })), [contacts])
  const remaining = groups.filter((group) => !done.has(group.key))

  const closeOnEscape = useEffectEvent(() => onClose?.())
  useLayoutEffect(() => {
    const dialog = dialogRef.current
    const previous = dialog.ownerDocument.activeElement
    if (dialog.showModal) dialog.showModal()
    else dialog.open = true
    const release = createFocusTrap(dialog, { onEscape: closeOnEscape })
    closeRef.current.focus()
    return () => {
      release()
      dialog.close?.()
      if (previous?.isConnected) previous.focus()
    }
  }, [])

  useLayoutEffect(() => {
    // Removing a focused group's buttons can otherwise leave focus on body.
    const dialog = dialogRef.current
    if (!dialog.contains(dialog.ownerDocument.activeElement)) closeRef.current.focus()
  }, [remaining.length])

  return (
    <dialog ref={dialogRef} role="dialog" className="contact-merge" aria-modal="true"
      aria-labelledby={titleId}
      onKeyDown={(event) => {
        if (event.key !== 'Tab' && event.key !== 'Escape') event.stopPropagation()
      }}
      onCancel={(event) => {
        event.preventDefault()
        onClose?.()
      }}>
      <header>
        <h2 id={titleId}>{t('Duplicate contacts')}</h2>
        <button type="button" ref={closeRef} onClick={() => onClose?.()}>{t('Close')}</button>
      </header>
      {remaining.length ? (
        <div className="contact-merge__body" tabIndex={0} role="region" aria-labelledby={titleId}>
          {remaining.map((group) => (
            <MergeGroup key={group.key} group={group} onMerge={onMerge} onIgnore={onIgnore}
              onDone={() => setDone((previous) => new Set(previous).add(group.key))} />
          ))}
        </div>
      ) : (
        <p className="contact-merge__empty" role="status">{t('No duplicate contacts found')}</p>
      )}
    </dialog>
  )
}

/**
 * onMerge(mergedPrimary, duplicateRecords) owns persistence. Resolve to
 * dismiss the group or reject to allow retry. Ignore is local to this dialog.
 */
export default function ContactMergeModal({ open = true, ...props }) {
  return open ? <ContactMergeDialog {...props} /> : null
}
