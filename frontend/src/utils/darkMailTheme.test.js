import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { adaptInlineEmailColors, buildDarkEmailStyleSheet } from './darkMailTheme.js'

const { DOMParser } = new JSDOM('').window
const parse = (html) => new DOMParser().parseFromString(html, 'text/html')

test('adapts light-only HTML and covers inline mail colors, legacy backgrounds and nested links', () => {
    const doc = parse(`
        <body bgcolor="#ffffff">
            <table style="background: white"><tr><td style="color: #111">
                <a href="#"><span style="color: black">View order</span></a>
            </td></tr></table>
        </body>
    `)
    const css = buildDarkEmailStyleSheet(doc)
    assert.match(css, /:root \{ background-color: #181a1e !important/)
    assert.match(css, /background-color: transparent !important/)
    assert.match(css, /color: #e8ebef !important/)
    assert.match(css, /body :is\(a\[href\], \[data-external-href\]\) :not/)
    assert.match(css, /color: #9dccff !important/)
    assert.match(css, /text-decoration: underline/)
})

test('the adaptive text and link colors both exceed 4.5:1 against the dark surface', () => {
    const css = buildDarkEmailStyleSheet(parse(''))
    const luminance = (color) => {
        const [red, green, blue] = color.match(/../g).map((hex) => {
            const channel = parseInt(hex, 16) / 255
            return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
        })
        return 0.2126 * red + 0.7152 * green + 0.0722 * blue
    }
    const colors = [...css.matchAll(/(?:background-)?color: #([\da-f]{6}) !important/g)]
    assert.equal(colors.length, 3)
    const [surface, text, link] = colors.map(([, color]) => luminance(color))
    assert.ok((text + 0.05) / (surface + 0.05) > 4.5)
    assert.ok((link + 0.05) / (surface + 0.05) > 4.5)
})

test('keeps photos, logos and CSS background images intact', () => {
    const doc = parse('<a href="#"><img style="background:white" src="cid:logo"><img src="cid:photo"></a>')
    const before = doc.documentElement.outerHTML
    const css = buildDarkEmailStyleSheet(doc)
    assert.match(css, /:not\(img, picture, picture \*\)/)
    assert.doesNotMatch(css, /\b(?:filter|background-image|background|opacity|mix-blend-mode):/)
    assert.equal(doc.documentElement.outerHTML, before)
})

for (const html of [
    '<style>@media (prefers-color-scheme: dark) { .card { color: white; } }</style>',
    '<style>@MEDIA screen and ( PREFERS-COLOR-SCHEME : DARK ) { .card { color: white; } }</style>',
    '<style media="screen, (prefers-color-scheme: dark)">.card { color: white; }</style>',
    '<style>@supports (display: grid) { @media (prefers-color-scheme: dark) { .card { color:white; } } }</style>',
]) {
    test(`leaves sender dark styles in control for ${html}`, () => {
        const css = buildDarkEmailStyleSheet(parse(html))
        assert.match(css, /color-scheme: dark/)
        assert.doesNotMatch(css, /!important/)
    })
}

for (const html of [
    '<style>@media (prefers-color-scheme: light) { p { color:black; } }</style>',
    '<style>@media print and (prefers-color-scheme: dark) { p { color:black; } }</style>',
    '<style media="(prefers-color-scheme: light)">@media (prefers-color-scheme: dark) { p { color:white; } }</style>',
    '<style>@media not all and (prefers-color-scheme: dark) { p { color:black; } }</style>',
    '<style>/* @media (prefers-color-scheme: dark) { p { color:white; } } */</style>',
    '<style>p::before { content: "@media (prefers-color-scheme: dark) {" }</style>',
    '<p>@media (prefers-color-scheme: dark) { p { color:white; } }</p>',
]) {
    test(`still adapts HTML without a positive dark rule for ${html}`, () => {
        assert.match(buildDarkEmailStyleSheet(parse(html)), /@layer guvercin-reader/)
    })
}

test('original light mode supplies canvas defaults without overriding authored colors', () => {
    const doc = parse('<style>@media (prefers-color-scheme: dark) { p { color:white; } }</style><p style="color:red">Message</p>')
    const css = buildDarkEmailStyleSheet(doc, { dark: false })
    assert.match(css, /:where\(:root\)/)
    assert.match(css, /color-scheme: only light/)
    assert.match(css, /background-color: #fff/)
    assert.doesNotMatch(css, /!important|@layer/)
    assert.match(doc.querySelector('p').getAttribute('style'), /color:red/)
})

test('restores important sender colors and preserves image and layout styles', () => {
    const doc = parse(`
        <p style="color:black!important; background:white!important; padding:12px!important">Message</p>
        <img style="background:white!important" src="cid:logo">
    `)
    const text = doc.querySelector('p').style
    const logo = doc.querySelector('img').style
    const restore = adaptInlineEmailColors(doc)
    assert.equal(text.getPropertyPriority('color'), '')
    assert.equal(text.getPropertyPriority('background'), '')
    assert.equal(text.getPropertyPriority('padding'), 'important')
    assert.equal(logo.getPropertyPriority('background'), 'important')
    restore()
    assert.equal(text.getPropertyValue('color'), 'black')
    assert.equal(text.getPropertyValue('background'), 'white')
    assert.equal(text.getPropertyPriority('color'), 'important')
    assert.equal(text.getPropertyPriority('background'), 'important')
})
