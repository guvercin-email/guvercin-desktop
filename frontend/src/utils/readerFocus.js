// Focus reading: the open message alone, with the app rail, mailboxes, mail
// list and tabs hidden around it. Pure rules, kept apart from MailSection so
// they can be tested without the whole mail workspace.

/** Layout bars hidden while focus reading is on (see MailDynamicLayout). */
export const READER_FOCUS_HIDDEN_BARS = Object.freeze(['mailboxes', 'maillist', 'tabs'])

/**
 * Whether focus reading may start or stay on. Only a message actually open in
 * the main reading pane qualifies: not a tab, a draft, an imported preview,
 * the list-only fullscreen, or a locked or source-less account.
 */
export function canUseReaderFocus({
    selectedMail = null,
    activeTabId = null,
    composing = false,
    importPreview = false,
    mailFullscreen = false,
    hasMailSource = true,
    keyringBlocked = false,
} = {}) {
    return Boolean(selectedMail) && !activeTabId && !composing && !importPreview
        && !mailFullscreen && hasMailSource && !keyringBlocked
}

/**
 * The element focus goes back to when focus reading ends: the one that had it
 * on entry, if it is still in the page, focusable and no longer hidden; else
 * the fallback (the focus toggle in the reader header).
 */
export function readerFocusReturnTarget(snapshot, fallback = null) {
    const node = snapshot?.returnFocus
    const usable = node && node.isConnected !== false && typeof node.focus === 'function'
        && !node.closest?.('[inert], [hidden]')
    return usable ? node : fallback
}

/**
 * Where to put the list's scroll position after focus reading ends: the saved
 * one only if the same message is still open in the same account. Otherwise
 * `null`, and the list keeps showing the row that is open now.
 */
export function readerFocusListScroll(snapshot, { accountId, mailKey } = {}) {
    if (!snapshot || snapshot.accountId !== accountId || snapshot.mailKey !== mailKey) return null
    return Number.isFinite(snapshot.listScroll) ? snapshot.listScroll : null
}
