/**
 * True inside the Tauri desktop shell. Tauri always injects `__TAURI_INTERNALS__`;
 * the `__TAURI__` global only exists with `withGlobalTauri`, which this app does
 * not enable, so checking it alone misreports the desktop app as a browser.
 */
export function isDesktopRuntime(win = typeof window === 'undefined' ? undefined : window) {
    return Boolean(win && typeof win === 'object' && '__TAURI_INTERNALS__' in win)
}
