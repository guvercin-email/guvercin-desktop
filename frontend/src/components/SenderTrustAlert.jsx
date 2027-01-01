import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import './SenderTrustAlert.css'

function explanation(code, t) {
    switch (code) {
    case 'display_name_spoof':
        return t('The display name shows a different email address from the sender address.')
    case 'reply_to_mismatch':
        return t('Replies go to a different domain than the sender.')
    case 'mixed_script':
        return t('This domain mixes letters from different writing systems that can look alike.')
    case 'punycode_domain':
        return t('This domain uses Punycode. Check how it looks in both forms.')
    case 'lookalike_domain':
        return t('This domain looks similar to one in your contacts.')
    default:
        return t('Check the sender address.')
    }
}

// Underline the differing span, keeping the original text intact for copying
// and screen readers. Work in code points so a match cannot split a surrogate.
function difference(value, other) {
    if (!other || value === other) return value
    const chars = Array.from(value)
    const reference = Array.from(other)
    let start = 0
    let end = chars.length
    let otherEnd = reference.length
    while (start < end && chars[start] === reference[start]) start++
    while (end > start && otherEnd > start && chars[end - 1] === reference[otherEnd - 1]) {
        end--
        otherEnd--
    }
    return <>{chars.slice(0, start).join('')}<strong>{chars.slice(start, end).join('')}</strong>{chars.slice(end).join('')}</>
}

function closeOnEscape(event) {
    if (event.key !== 'Escape' || !event.currentTarget.open) return
    event.preventDefault()
    event.currentTarget.open = false
    event.currentTarget.querySelector('summary').focus()
}

function Signal({ signal, t }) {
    const { code, detail } = signal
    const labels = {
        displayName: t('Display name'),
        from: t('From'),
        replyTo: t('Reply-to address'),
        returnPath: t('Return-Path (delivery notices)'),
        punycode: t('Punycode'),
        contact: t('Domain in your contacts'),
    }
    const subject = detail.replyTo ?? detail.from ?? detail.returnPath
    return (
        <li>
            <details onKeyDown={closeOnEscape}>
                <summary>
                    {explanation(code, t)}
                    {' '}<code dir="ltr">{subject}</code>
                </summary>
                <dl>
                    {Object.entries(detail).map(([field, value]) => (
                        <div key={field}>
                            <dt>{labels[field]}</dt>
                            <dd>
                                <code dir="ltr">
                                    {field === 'punycode' ? value : difference(value, field === 'contact' ? subject : detail.contact)}
                                </code>
                            </dd>
                        </div>
                    ))}
                </dl>
            </details>
        </li>
    )
}

/** Pass the result of analyzeSenderTrust as the analysis prop. */
export default function SenderTrustAlert({ analysis }) {
    const { t } = useTranslation()
    const titleId = useId()
    if (!analysis || analysis.riskLevel === 'none' || !analysis.signals?.length) return null
    const high = analysis.riskLevel === 'high'
    return (
        <section className="sender-trust" data-risk={analysis.riskLevel} role="alert" aria-labelledby={titleId}>
            <strong id={titleId}>
                <span aria-hidden="true">{high ? '⚠' : 'ⓘ'} </span>
                {high ? t('Possible sender impersonation') : t('Check the sender address.')}
            </strong>
            <ul>
                {analysis.signals.map(signal => (
                    <Signal key={JSON.stringify(signal)} signal={signal} t={t} />
                ))}
            </ul>
        </section>
    )
}
