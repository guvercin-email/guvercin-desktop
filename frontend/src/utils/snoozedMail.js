export function readSnoozedMail(accountId) {
    try {
        const entries = JSON.parse(localStorage.getItem(`snoozed_mail_${accountId}`) || '[]')
        return Array.isArray(entries)
            ? entries.filter((entry) => typeof entry?.key === 'string' && Number.isFinite(entry.until))
            : []
    } catch {
        return []
    }
}
