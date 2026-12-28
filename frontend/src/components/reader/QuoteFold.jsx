import React, { useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { countQuoteLines, splitPlainQuote } from '../../utils/quoteDetect.js'
import '../ComposeInline.css'

function FoldToggle({ expanded, onToggle, controls, showLabel, hideLabel }) {
    return (
        <button
            type="button"
            className="guv-quote-toggle"
            aria-expanded={expanded}
            aria-controls={controls}
            onClick={onToggle}
            title={expanded ? hideLabel : showLabel}
        >
            <span className="guv-quote-toggle__dots" aria-hidden="true">•••</span>
            <span>{expanded ? hideLabel : showLabel}</span>
        </button>
    )
}

/**
 * Plain-text mail body with its trailing quoted history (and signature)
 * collapsed behind accessible toggles. The full text is always in the DOM for
 * print and copy; collapsed parts are hidden on screen only.
 */
export default function QuoteFold({ text, className = 'db-mail-body', emptyLabel }) {
    const { t } = useTranslation()
    const baseId = useId()
    const split = useMemo(() => splitPlainQuote(text || ''), [text])
    // Counted on the quote alone: a folded signature never adds to it.
    const quoteLines = useMemo(() => countQuoteLines(split.quote), [split.quote])
    const [showQuote, setShowQuote] = useState(false)
    const [showSignature, setShowSignature] = useState(false)

    if (!text) return <div className={className}>{emptyLabel ?? t('(No content)')}</div>
    if (!split.hasFold) return <div className={className}>{text}</div>

    const quoteId = `${baseId}-quote`
    const signatureId = `${baseId}-signature`
    // With a quote present, the signature folds together with it.
    const tail = split.quote ? `${split.signature}${split.quote}` : ''

    return (
        <div className={`${className} guv-quote-fold-plain`}>
            <span>{split.main.replace(/\s+$/, '')}</span>
            {split.quote ? (
                <div className="guv-quote-fold-plain__section">
                    <FoldToggle
                        expanded={showQuote}
                        onToggle={() => setShowQuote((v) => !v)}
                        controls={quoteId}
                        showLabel={quoteLines > 0
                            ? t('Show quoted text · lines: {{lines}}', { lines: quoteLines })
                            : t('Show quoted text')}
                        hideLabel={t('Hide quoted text')}
                    />
                    <div id={quoteId} className="guv-quote-fold-plain__hidden" data-collapsed={showQuote ? 'false' : 'true'}>
                        {tail}
                    </div>
                </div>
            ) : (
                <div className="guv-quote-fold-plain__section">
                    <FoldToggle
                        expanded={showSignature}
                        onToggle={() => setShowSignature((v) => !v)}
                        controls={signatureId}
                        showLabel={t('Show signature')}
                        hideLabel={t('Hide signature')}
                    />
                    <div id={signatureId} className="guv-quote-fold-plain__hidden" data-collapsed={showSignature ? 'false' : 'true'}>
                        {split.signature}
                    </div>
                </div>
            )}
        </div>
    )
}
