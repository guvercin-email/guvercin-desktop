import i18n from 'i18next'

// Dates and times follow the interface language, as the calendar and task
// views already do, so one screen never mixes 20:30 and 8:30 PM.
export function uiLocale() {
    return i18n.language || undefined
}
