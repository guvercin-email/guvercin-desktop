/**
 * Sanitizes a compose draft before persisting a crash-recovery copy to
 * unencrypted localStorage:
 * - Strips attachment binary/base64 payloads (keeping minimal metadata only)
 *   so large attachments never trigger QuotaExceededError and sensitive file
 *   bytes are not written to localStorage.
 * - Strips Bcc recipients so sensitive blind-copy addresses are not persisted
 *   in unencrypted localStorage.
 */
export function sanitizeDraftForLocalRecovery(draft) {
    if (!draft || typeof draft !== 'object') return draft
    const sanitizedAttachments = Array.isArray(draft.attachments)
        ? draft.attachments.map((attachment) => {
            if (!attachment || typeof attachment !== 'object') return attachment
            const {
                base64: _base64,
                data_base64: _dataBase64,
                data: _data,
                content: _content,
                bytes: _bytes,
                ...meta
            } = attachment
            return { ...meta, strippedFromRecovery: true }
        })
        : []

    return {
        ...draft,
        bcc: Array.isArray(draft.bcc) ? [] : '',
        bccList: Array.isArray(draft.bccList) ? [] : undefined,
        bccRecipients: [],
        attachments: sanitizedAttachments,
    }
}

/**
 * Persists a sanitized draft recovery copy to localStorage.
 * Returns `{ ok: true }` on success or `{ ok: false, error }` on failure,
 * logging a clear warning and invoking `onError` when storage fails.
 */
export function persistDraftRecovery(key, draft, onError) {
    try {
        const sanitized = sanitizeDraftForLocalRecovery(draft)
        localStorage.setItem(key, JSON.stringify({ savedAt: Date.now(), draft: sanitized }))
        return { ok: true }
    } catch (error) {
        console.warn(`[draftRecovery] Could not persist local recovery copy for "${key}":`, error)
        onError?.(error)
        return { ok: false, error }
    }
}
