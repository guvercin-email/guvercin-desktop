import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { downloadBlob, isNativeDownloadAvailable, saveNativeDownload } from '../utils/api.js'
import { generateArchiveProof, verifyArchiveProof } from '../utils/archiveProof.js'
import { createFocusTrap } from '../utils/focusTrap.js'
import './ArchiveProofModal.css'

export default function ArchiveProofModal({ open = true, message, onClose }) {
    if (!open || !message) return null
    return <ProofDialog message={message} onClose={onClose} />
}

function ProofDialog({ message, onClose }) {
    const { t } = useTranslation()
    const id = useId()
    const dialog = useRef(null)
    const [tab, setTab] = useState(0)
    const [generated, setGenerated] = useState(null)
    const close = useEffectEvent(() => onClose?.())

    useLayoutEffect(() => {
        const node = dialog.current
        const trigger = node.ownerDocument.activeElement
        if (node.showModal) node.showModal()
        else node.open = true
        const release = createFocusTrap(node, { onEscape: close })
        node.querySelector('[aria-selected="true"]').focus()
        return () => {
            release()
            node.close?.()
            if (trigger?.isConnected) trigger.focus({ preventScroll: true })
        }
    }, [])

    useEffect(() => {
        let active = true
        generateArchiveProof(message).then(
            proof => { if (active) setGenerated({ message, proof }) },
            () => { if (active) setGenerated({ message, proof: null }) },
        )
        return () => { active = false }
    }, [message])

    const ready = generated?.message === message
    const unavailable = t('Cannot hash this message. Check that the full body and all attachment bytes are available locally.')
    const labels = {
        headers: t('Message headers'),
        body: t('Message body'),
        attachments: t('Attachments'),
        bundle: t('Proof bundle'),
    }

    function navigate(event) {
        const next = { ArrowLeft: 1 - tab, ArrowRight: 1 - tab, Home: 0, End: 1 }[event.key]
        if (next == null) return
        event.preventDefault()
        setTab(next)
        event.currentTarget.children[next].focus()
    }

    return (
        <dialog ref={dialog} className="archive-proof" aria-modal="true"
            aria-labelledby={id} aria-describedby={`${id}-scope`}
            onCancel={event => {
                event.preventDefault()
                onClose?.()
            }}
            onKeyDown={event => {
                if (event.key !== 'Tab' && event.key !== 'Escape') event.stopPropagation()
            }}>
            <header>
                <h2 id={id}>{t('Archive proof')}</h2>
                <button type="button" onClick={onClose}>{t('Close')}</button>
            </header>
            {message.subject && <p><bdi>{message.subject}</bdi></p>}
            <div role="tablist" aria-labelledby={id} onKeyDown={navigate}>
                {[t('Generate proof'), t('Verify proof')].map((label, index) => (
                    <button key={index} type="button" role="tab" id={`${id}-tab-${index}`}
                        aria-selected={tab === index} aria-controls={`${id}-panel-${index}`}
                        tabIndex={tab === index ? 0 : -1} onClick={() => setTab(index)}>
                        {label}
                    </button>
                ))}
            </div>
            {!ready && <p role="status">{t('Calculating SHA-256…')}</p>}
            {ready && !generated.proof && <p role="alert">{unavailable}</p>}
            <section role="tabpanel" hidden={tab !== 0} id={`${id}-panel-0`} aria-labelledby={`${id}-tab-0`}>
                {ready && generated.proof && <Fingerprints proof={generated.proof} labels={labels} />}
            </section>
            <section role="tabpanel" hidden={tab !== 1} id={`${id}-panel-1`} aria-labelledby={`${id}-tab-1`}>
                {ready && generated.proof && <Verifier message={message} labels={labels} unavailable={unavailable} />}
            </section>
            <footer id={`${id}-scope`}>
                {t('Proves this local copy has not changed since hashing; does not replace a third-party timestamp authority.')}
            </footer>
        </dialog>
    )
}

function Fingerprints({ proof, labels }) {
    const { t } = useTranslation()
    const [notice, setNotice] = useState('')

    async function download() {
        setNotice('')
        const blob = new Blob([JSON.stringify(proof)], { type: 'application/json' })
        const filename = `guvercin-proof-${proof.bundle.slice(0, 12)}.json`
        try {
            if (isNativeDownloadAvailable()) await saveNativeDownload(blob, filename)
            else downloadBlob(blob, filename)
        } catch {
            setNotice(t('Download failed'))
        }
    }

    async function copy() {
        try {
            await navigator.clipboard.writeText(proof.bundle)
            setNotice(t('Copied'))
        } catch {
            setNotice(t('Could not copy to clipboard'))
        }
    }

    return (
        <>
            <dl>
                {['bundle', 'headers', 'body'].map(key => (
                    <div key={key}>
                        <dt>{labels[key]}{key === 'bundle' && ' · SHA-256'}</dt>
                        <dd><code dir="ltr">{proof[key]}</code></dd>
                    </div>
                ))}
                {proof.attachments.map((file, index) => (
                    <div key={index}>
                        <dt><bdi>{file.filename}</bdi> · <bdi>{file.size} B</bdi></dt>
                        <dd><code dir="ltr">{file.sha256}</code></dd>
                    </div>
                ))}
            </dl>
            <p>{t('Keep the proof separate from the message. It includes attachment names and sizes.')}</p>
            <div className="archive-proof__actions">
                <button type="button" className="archive-proof__primary" onClick={download}>{t('Download proof (.json)')}</button>
                <button type="button" onClick={copy}>{t('Copy SHA-256')}</button>
            </div>
            <div role="status">{notice}</div>
        </>
    )
}

function Verifier({ message, labels, unavailable }) {
    const { t } = useTranslation()
    const id = useId()
    const [json, setJson] = useState('')
    const [result, setResult] = useState(null)
    const [pending, setPending] = useState(false)
    const request = useRef(0)

    function edit(value) {
        request.current++
        setJson(value)
        setPending(false)
        setResult(null)
    }

    async function verify(value) {
        const token = ++request.current
        setResult(null)
        setPending(true)
        try {
            const input = typeof value === 'string' ? value : await value.text()
            if (token !== request.current) return
            setJson(input)
            const report = await verifyArchiveProof(message, input)
            if (token === request.current) setResult(report)
        } catch {
            if (token === request.current) setResult({ mismatches: ['invalid-proof'] })
        } finally {
            if (token === request.current) setPending(false)
        }
    }

    function drop(event) {
        event.preventDefault()
        const { files } = event.dataTransfer
        const value = files?.length ? files[0] : event.dataTransfer.getData('text/plain')
        edit('')
        void verify(value)
    }

    const invalid = result?.mismatches.includes('invalid-proof')
    const missing = result?.mismatches.includes('unavailable')
    let feedback
    if (pending) feedback = t('Verifying…')
    else if (invalid) feedback = t('Invalid or unsupported proof JSON.')
    else if (missing) feedback = unavailable
    else if (result?.valid) feedback = t('This message matches the proof.')
    else if (result) feedback = t('This message and proof do not match.')

    return (
        <div onDragOver={event => event.preventDefault()} onDrop={drop}>
            <label htmlFor={id}>{t('Paste proof JSON or drop a .json file here.')}</label>
            <textarea id={id} dir="ltr" spellCheck={false} rows={6} value={json}
                onChange={event => edit(event.target.value)} />
            <div className="archive-proof__actions">
                <input type="file" accept=".json,application/json" aria-label={t('Choose proof file')}
                    onChange={event => {
                        const file = event.target.files[0]
                        event.target.value = ''
                        if (file) {
                            edit('')
                            void verify(file)
                        }
                    }} />
                <button type="button" className="archive-proof__primary" disabled={!json.trim() || pending}
                    onClick={() => verify(json)}>{t('Verify')}</button>
            </div>
            <div role="status">
                {feedback && <strong>{feedback}</strong>}
                {result && !invalid && !missing && <ul>
                    {Object.entries(result.checks).map(([key, matches]) => (
                        <li key={key}>{labels[key]} · {matches ? t('Match') : t('Mismatch')}</li>
                    ))}
                </ul>}
            </div>
        </div>
    )
}
