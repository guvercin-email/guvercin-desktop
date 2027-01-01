// The mail document lives in an isolated frame without the host's theme variables.
const SURFACE = '#191a1d'
const TEXT = '#f2f3f5'
const originals = new WeakMap()

// CSS named colors also work in detached DOMParser documents (no defaultView).
const named = {
    aliceblue: 'f0f8ff', antiquewhite: 'faebd7', aqua: '00ffff', aquamarine: '7fffd4',
    azure: 'f0ffff', beige: 'f5f5dc', bisque: 'ffe4c4', black: '000000', blanchedalmond: 'ffebcd',
    blue: '0000ff', blueviolet: '8a2be2', brown: 'a52a2a', burlywood: 'deb887', cadetblue: '5f9ea0',
    chartreuse: '7fff00', chocolate: 'd2691e', coral: 'ff7f50', cornflowerblue: '6495ed',
    cornsilk: 'fff8dc', crimson: 'dc143c', cyan: '00ffff', darkblue: '00008b', darkcyan: '008b8b',
    darkgoldenrod: 'b8860b', darkgray: 'a9a9a9', darkgreen: '006400', darkkhaki: 'bdb76b',
    darkmagenta: '8b008b', darkolivegreen: '556b2f', darkorange: 'ff8c00', darkorchid: '9932cc',
    darkred: '8b0000', darksalmon: 'e9967a', darkseagreen: '8fbc8f', darkslateblue: '483d8b',
    darkslategray: '2f4f4f', darkturquoise: '00ced1', darkviolet: '9400d3', deeppink: 'ff1493',
    deepskyblue: '00bfff', dimgray: '696969', dodgerblue: '1e90ff', firebrick: 'b22222',
    floralwhite: 'fffaf0', forestgreen: '228b22', fuchsia: 'ff00ff', gainsboro: 'dcdcdc',
    ghostwhite: 'f8f8ff', gold: 'ffd700', goldenrod: 'daa520', gray: '808080', green: '008000',
    greenyellow: 'adff2f', honeydew: 'f0fff0', hotpink: 'ff69b4', indianred: 'cd5c5c',
    indigo: '4b0082', ivory: 'fffff0', khaki: 'f0e68c', lavender: 'e6e6fa', lavenderblush: 'fff0f5',
    lawngreen: '7cfc00', lemonchiffon: 'fffacd', lightblue: 'add8e6', lightcoral: 'f08080',
    lightcyan: 'e0ffff', lightgoldenrodyellow: 'fafad2', lightgray: 'd3d3d3', lightgreen: '90ee90',
    lightpink: 'ffb6c1', lightsalmon: 'ffa07a', lightseagreen: '20b2aa', lightskyblue: '87cefa',
    lightslategray: '778899', lightsteelblue: 'b0c4de', lightyellow: 'ffffe0', lime: '00ff00',
    limegreen: '32cd32', linen: 'faf0e6', magenta: 'ff00ff', maroon: '800000',
    mediumaquamarine: '66cdaa', mediumblue: '0000cd', mediumorchid: 'ba55d3', mediumpurple: '9370db',
    mediumseagreen: '3cb371', mediumslateblue: '7b68ee', mediumspringgreen: '00fa9a',
    mediumturquoise: '48d1cc', mediumvioletred: 'c71585', midnightblue: '191970', mintcream: 'f5fffa',
    mistyrose: 'ffe4e1', moccasin: 'ffe4b5', navajowhite: 'ffdead', navy: '000080', oldlace: 'fdf5e6',
    olive: '808000', olivedrab: '6b8e23', orange: 'ffa500', orangered: 'ff4500', orchid: 'da70d6',
    palegoldenrod: 'eee8aa', palegreen: '98fb98', paleturquoise: 'afeeee', palevioletred: 'db7093',
    papayawhip: 'ffefd5', peachpuff: 'ffdab9', peru: 'cd853f', pink: 'ffc0cb', plum: 'dda0dd',
    powderblue: 'b0e0e6', purple: '800080', rebeccapurple: '663399', red: 'ff0000',
    rosybrown: 'bc8f8f', royalblue: '4169e1', saddlebrown: '8b4513', salmon: 'fa8072',
    sandybrown: 'f4a460', seagreen: '2e8b57', seashell: 'fff5ee', sienna: 'a0522d', silver: 'c0c0c0',
    skyblue: '87ceeb', slateblue: '6a5acd', slategray: '708090', snow: 'fffafa', springgreen: '00ff7f',
    steelblue: '4682b4', tan: 'd2b48c', teal: '008080', thistle: 'd8bfd8', tomato: 'ff6347',
    turquoise: '40e0d0', violet: 'ee82ee', wheat: 'f5deb3', white: 'ffffff', whitesmoke: 'f5f5f5',
    yellow: 'ffff00', yellowgreen: '9acd32',
}

function channel(value, max) {
    if (!/^[+-]?(?:\d*\.)?\d+%?$/.test(value)) return NaN
    const number = value.endsWith('%') ? parseFloat(value) / 100 * max : Number(value)
    return Math.max(0, Math.min(max, number))
}

/** Return sRGB channels (0–255) and alpha (0–1), or null for unresolved colors. */
export function parseColor(value) {
    if (typeof value !== 'string') return null
    const text = value.trim().toLowerCase()
    if (text === 'transparent') return [0, 0, 0, 0]
    const name = text.replace('grey', 'gray')
    let hex = Object.hasOwn(named, name) ? named[name] : /^#([a-f\d]{3,4}|[a-f\d]{6}|[a-f\d]{8})$/.exec(text)?.[1]
    if (hex) {
        if (hex.length <= 4) hex = [...hex].map((digit) => digit + digit).join('')
        const [r, g, b, a = 255] = hex.match(/../g).map((pair) => parseInt(pair, 16))
        return [r, g, b, a / 255]
    }

    const rgb = /^rgba?\(([^()]+)\)$/.exec(text)?.[1].trim()
    if (!rgb) return null
    const legacy = rgb.includes(',')
    const [channels, alpha = '1', extra] = legacy ? [rgb] : rgb.split('/')
    const parts = channels.trim().split(legacy ? ',' : /\s+/).map((part) => part.trim())
    if (extra !== undefined || (parts.length !== 3 && !(legacy && parts.length === 4))) return null
    const [r, g, b, a = alpha.trim()] = parts
    const result = [channel(r, 255), channel(g, 255), channel(b, 255), channel(a, 1)]
    return result.every(Number.isFinite) ? result : null
}

function linear(channel) {
    const value = channel / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
}

// Translucent colors need a known composite before a WCAG ratio is meaningful.
export function relativeLuminance(color) {
    const rgb = Array.isArray(color) ? color : parseColor(color)
    if (!rgb || (rgb.length === 4 && rgb[3] !== 1)) return null
    return 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2])
}

export function contrastRatio(foreground, background = SURFACE) {
    const a = relativeLuminance(foreground)
    const b = relativeLuminance(background)
    if (a === null || b === null) return null
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

// Undefined lets the parent show through. Null means the backdrop is uncertain.
function backgroundOf(element, computed) {
    const { style } = element
    const image = computed?.backgroundImage || style.backgroundImage
    if (image && image !== 'none') return null
    if (style.background && !style.backgroundColor) return null
    const value = style.backgroundColor || element.getAttribute('bgcolor') || computed?.backgroundColor
    if (!value) return undefined
    const color = parseColor(value)
    if (color?.[3] === 0) return undefined
    return color?.[3] === 1 ? color : null
}

/** Adjust only inline declarations in an already sanitized, dark-mode mail document. */
export function rescueDarkModeStyles(doc) {
    const changes = []
    const backgrounds = new WeakMap()
    const saved = originals.get(doc) ?? new Map()
    const view = doc.styleSheets.length ? doc.defaultView : null
    // SHOW_ELEMENT / FILTER_REJECT skips entire graphic and non-content subtrees.
    const walker = doc.createTreeWalker(doc, 1, (node) => {
        if (!node.style || node.style.display === 'none') return 2
        return node.matches('head, script, style, template, img, picture, svg, [hidden]') ? 2 : 1
    })
    // Read before writing to avoid forcing a style recalculation per change.
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const parent = node.parentElement ? backgrounds.get(node.parentElement) : SURFACE
        const own = backgroundOf(node, view?.getComputedStyle(node))
        const dim = node.style.backgroundColor && relativeLuminance(own) > 0.72
        const background = dim ? SURFACE : own === undefined ? parent : own
        backgrounds.set(node, background)
        if (saved.has(node) || !background) continue
        const lightness = relativeLuminance(node.style.color)
        const lift = lightness !== null && lightness < 0.25
            && contrastRatio(TEXT, background) > contrastRatio('black', background)
        if (dim || lift) changes.push({ node, dim, lift })
    }

    for (const { node, dim, lift } of changes) {
        const original = node.getAttribute('style')
        const properties = []
        function replace(name, value) {
            const { style } = node
            properties.push([name, style.getPropertyValue(name), style.getPropertyPriority(name)])
            style.setProperty(name, value, 'important')
        }
        if (dim) replace('background-color', SURFACE)
        if (lift) replace('color', TEXT)
        saved.set(node, { original, adjusted: node.getAttribute('style'), properties })
    }
    if (changes.length) originals.set(doc, saved)
    return { adjustedNodes: changes.length, applied: changes.length > 0 }
}

export function restoreOriginalStyles(doc) {
    const saved = originals.get(doc)
    if (!saved) return
    for (const [node, { original, adjusted, properties }] of saved) {
        // Restore shorthand and spelling exactly unless another reader control
        // has since changed inline styles (e.g. folding a quoted reply).
        if (node.getAttribute('style') === adjusted) {
            node.setAttribute('style', original)
        } else {
            for (const property of properties) node.style.setProperty(...property)
        }
    }
    originals.delete(doc)
}
