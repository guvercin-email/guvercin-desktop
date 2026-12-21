// Match positive dark media queries in style elements and their media attributes.
const darkPreference = /\(\s*prefers-color-scheme\s*:\s*dark\s*\)/i
const darkSurface = '#202225'
const darkText = '#f2f3f5'
const darkLink = '#6cc1e8'
const responsiveMedia = ':where(img, video, table) { max-width: 100%; }\n:where(img, video) { height: auto; }'

function hasDarkPreference(media) {
    return media.split(',').some((query) => (
        !/\b(?:not|print)\b/i.test(query) && darkPreference.test(query)
    ))
}

export function hasDarkEmailStyles(doc) {
    return Array.from(doc.querySelectorAll('style')).some((style) => {
        const media = style.getAttribute('media') || ''
        if (hasDarkPreference(media)) return true
        // Rules in a light-only or print-only stylesheet cannot supply
        // dark colors in the reading pane.
        if (media && media.split(',').every((query) => (
            /^\s*(?:only\s+)?print\b/i.test(query)
            || (!/\bnot\b/i.test(query) && /\(\s*prefers-color-scheme\s*:\s*light\s*\)/i.test(query))
        ))) return false
        const css = style.textContent.replace(/\/\*[\s\S]*?\*\/|"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*'/g, '')
        return Array.from(css.matchAll(/@media\b\s*([^{}]+)\{/gi), ([, query]) => query)
            .some(hasDarkPreference)
    })
}

/**
 * Build the reader stylesheet for a sanitized email document. The iframe's
 * color-scheme also needs to match so the sender's media queries can run.
 */
export function buildDarkEmailStyleSheet(doc, { dark = true } = {}) {
    if (!dark) {
        return `:where(:root) { color-scheme: only light; background-color: #fff; color: #1a1a1a; }
${responsiveMedia}`
    }

    const canvas = `:where(:root) { color-scheme: dark; background-color: ${darkSurface}; color: ${darkText}; }
:where(a[href], [data-external-href]) { color: ${darkLink}; }
${responsiveMedia}`
    if (hasDarkEmailStyles(doc)) return canvas

    // Important rules in a layer outrank unlayered sender styles. Preserve
    // image pixels, CSS background images, and the backing color on images.
    return `${canvas}
@layer guvercin-reader {
    :root { background-color: ${darkSurface} !important; }
    body, body :not(img, picture, picture *) {
        background-color: transparent !important;
        color: ${darkText} !important;
        -webkit-text-fill-color: currentColor !important;
    }
    body :is(a[href], [data-external-href]),
    body :is(a[href], [data-external-href]) :not(img, picture, picture *) {
        color: ${darkLink} !important;
        text-decoration: underline;
    }
}`
}

// Inline important colors outrank the reader stylesheet. Temporarily lower
// their priority so toggling back can restore the sender's declarations.
export function adaptInlineEmailColors(doc) {
    const restore = []
    for (const element of doc.querySelectorAll('[style]:not(img, picture, picture *)')) {
        const { style } = element
        for (const property of ['background', 'background-color', 'color', '-webkit-text-fill-color']) {
            if (style.getPropertyPriority(property) !== 'important') continue
            const value = style.getPropertyValue(property)
            style.setProperty(property, value)
            restore.push(() => style.setProperty(property, value, 'important'))
        }
    }
    return () => restore.reverse().forEach((reset) => reset())
}
