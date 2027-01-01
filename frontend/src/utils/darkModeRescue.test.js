import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import {
    contrastRatio, parseColor, relativeLuminance, rescueDarkModeStyles, restoreOriginalStyles,
} from './darkModeRescue.js'

const { DOMParser } = new JSDOM('').window
const parse = (html) => new DOMParser().parseFromString(html, 'text/html')
const surface = 'rgb(25, 26, 29)'
const text = 'rgb(242, 243, 245)'
const unchanged = { adjustedNodes: 0, applied: false }

test('parses short and long hex, alpha, legacy and modern RGB, and named colors', () => {
    for (const value of ['#639', '#639F', ' #663399 ', '#663399ff', 'RebeccaPurple',
        'rgb(102, 51, 153)', 'rgb(40% 20% 60% / 100%)', 'rgba(102, 51, 153, 1)']) {
        assert.deepEqual(parseColor(value), [102, 51, 153, 1], value)
    }
    assert.deepEqual(parseColor('DarkSlateGrey'), [47, 79, 79, 1])
    assert.deepEqual(parseColor('#fff8'), [255, 255, 255, 136 / 255])
    assert.deepEqual(parseColor('rgba(-1, 999, 42, .5)'), [0, 255, 42, 0.5])
    assert.deepEqual(parseColor('transparent'), [0, 0, 0, 0])
})

test('rejects incomplete, contextual and invalid values without treating them as black', () => {
    for (const value of ['', null, undefined, 'constructor', 'toString', 'currentColor', 'var(--ink)',
        '#00000', '#ggg', 'rgb(1 2)', 'rgb(1,2,3) red', 'rgb(1 2 3 4)', 'rgb(1 2 3 / .1 / .2)']) {
        assert.equal(parseColor(value), null, value)
        assert.equal(relativeLuminance(value), null, value)
    }
    assert.equal(contrastRatio('rgba(1,2,3,0.5)'), null)
})

test('uses WCAG sRGB linearization and symmetric ratios, defaulting to the dark reader', () => {
    assert.equal(relativeLuminance('black'), 0)
    assert.equal(relativeLuminance('white'), 1)
    assert.equal(relativeLuminance('red'), 0.2126)
    assert.ok(Math.abs(relativeLuminance('#808080') - 0.21586) < 0.00001)
    assert.ok(Math.abs(relativeLuminance('#0a0a0a') - 10 / 255 / 12.92) < 1e-10)
    assert.equal(contrastRatio('#fff', '#000'), 21)
    assert.equal(contrastRatio('black', 'white'), 21)
    assert.equal(contrastRatio('#191a1d'), 1)
    assert.ok(Math.abs(contrastRatio('#f2f3f5') - 15.67258) < 0.00001)
})

test('counts each element once and respects both luminance thresholds', () => {
    const doc = parse(`
        <div style="background: #ddd; color: #888">Both</div>
        <div style="background-color:#dcdcdc; color:black">Keep the contrast</div>
        <div style="color:#898989">Keep the text</div>
        <div style="background:ivory;color:white">Background only</div>
        <div style="color:rgb(10, 25, 36)">Text only</div>
    `)
    const [both, medium, keep, bg, fg] = doc.querySelectorAll('div')
    assert.deepEqual(rescueDarkModeStyles(doc), { adjustedNodes: 3, applied: true })
    assert.equal(both.style.backgroundColor, surface)
    assert.equal(both.style.color, text)
    assert.equal(medium.getAttribute('style'), 'background-color:#dcdcdc; color:black')
    assert.equal(keep.getAttribute('style'), 'color:#898989')
    assert.equal(bg.style.backgroundColor, surface)
    assert.equal(bg.style.color, 'white')
    assert.equal(fg.style.color, text)
    assert.equal(fg.style.backgroundColor, '')
})

test('uses the nearest post-rescue background through nested transparent wrappers', () => {
    const doc = parse(`
        <table style="background:whitesmoke"><tr>
            <td><span style="color: navy">Lift</span></td>
            <td style="background:#aaa"><div style="background:transparent">
                <span style="color:black">Keep</span>
                <span style="background:#222;color:black">Lift</span>
            </div></td>
            <td bgcolor="#cccccc"><span style="color:black">Keep</span></td>
        </tr></table>
    `)
    assert.deepEqual(rescueDarkModeStyles(doc), { adjustedNodes: 3, applied: true })
    assert.deepEqual([...doc.querySelectorAll('span')].map((node) => node.style.color),
        [text, 'black', text, 'black'])
})

test('leaves images, SVG descendants, hidden blocks and uncertain backgrounds alone', () => {
    const doc = parse(`
        <img src="cid:logo" style="background:white;color:black">
        <picture style="background:white"><img style="background:white"></picture>
        <svg style="background:white"><g style="color:black"><text style="color:black">Logo</text></g></svg>
        <div hidden><b style="color:black">Preheader</b></div>
        <div style="display:none;background:white">Hidden</div>
        <div style="background:linear-gradient(white, navy) white; color:black"><b style="color:black">Hero</b></div>
        <div style="background:url(cid:banner) white;color:black">Banner</div>
        <div style="background-color:#ffffff80;color:black"><b style="color:black">Overlay</b></div>
        <div style="background:var(--sender);color:black">Variable</div>
        <span style="color:rgba(0,0,0,.1)">Faint</span>
        <span style="color:transparent">Invisible</span>
    `)
    const before = doc.documentElement.outerHTML
    assert.deepEqual(rescueDarkModeStyles(doc), unchanged)
    assert.equal(doc.documentElement.outerHTML, before)
})

test('live stylesheet backdrops inform the decision without rewriting CSS or unstyled text', () => {
    const { document: doc } = new JSDOM(`
        <style>.card { background:white } .night { background:#222 }</style>
        <section class="card"><p style="background:transparent;color:black">Keep</p></section>
        <section class="night"><p style="color:black">Lift</p><p>Inherit</p></section>
    `).window
    assert.deepEqual(rescueDarkModeStyles(doc), { adjustedNodes: 1, applied: true })
    const [keep, lift, inherit] = doc.querySelectorAll('p')
    assert.equal(keep.style.color, 'black')
    assert.equal(lift.style.color, text)
    assert.equal(inherit.hasAttribute('style'), false)
    assert.equal(doc.querySelector('style').textContent, '.card { background:white } .night { background:#222 }')
})

test('repeat calls are idempotent and restore byte-exact declarations independently per document', () => {
    const first = parse('<p style="color:Black!important; padding: 3px; background:#FFF !important">A</p>')
    const second = parse('<body style="color:black">B</body>')
    const before = first.documentElement.outerHTML
    const p = first.querySelector('p')
    restoreOriginalStyles(first)
    for (let cycle = 0; cycle < 2; cycle++) {
        assert.deepEqual(rescueDarkModeStyles(first), { adjustedNodes: 1, applied: true })
        rescueDarkModeStyles(second)
        assert.deepEqual(rescueDarkModeStyles(first), unchanged)
        assert.equal(p.style.getPropertyPriority('color'), 'important')
        assert.equal(p.style.getPropertyPriority('background-color'), 'important')
        assert.equal(p.style.padding, '3px')
        restoreOriginalStyles(first)
        restoreOriginalStyles(first)
        assert.equal(first.documentElement.outerHTML, before)
        assert.equal(second.body.style.color, text)
    }
    restoreOriginalStyles(second)
    assert.equal(second.body.getAttribute('style'), 'color:black')
})

test('preserves changes from other reader controls during rescue', () => {
    const doc = parse('<blockquote style="color:black!important;background:white">Quote</blockquote>')
    const { style } = doc.querySelector('blockquote')
    rescueDarkModeStyles(doc)
    style.display = 'none'
    restoreOriginalStyles(doc)
    assert.equal(style.display, 'none')
    assert.equal(style.color, 'black')
    assert.equal(style.getPropertyPriority('color'), 'important')
    assert.equal(style.backgroundColor, 'white')
    assert.equal(style.getPropertyPriority('background-color'), '')
})

test('only style attributes change, preserving DOM identity, listeners and inert content', () => {
    const { window } = new JSDOM(`
        <main style="color:black;background:white">
            <button>Read</button><script>window.runs = (window.runs || 0) + 1</script>
            &lt;img src=x onerror="window.runs++"&gt;
        </main>
    `, { runScripts: 'dangerously' })
    const doc = window.document
    const button = doc.querySelector('button')
    let clicks = 0
    button.addEventListener('click', () => clicks++)
    const observer = new window.MutationObserver(() => {})
    observer.observe(doc, { subtree: true, childList: true, attributes: true, characterData: true })
    rescueDarkModeStyles(doc)
    restoreOriginalStyles(doc)
    const mutations = observer.takeRecords()
    observer.disconnect()
    assert.ok(mutations.length > 0)
    assert.ok(mutations.every((record) => record.attributeName === 'style'))
    doc.querySelector('button').click()
    assert.equal(clicks, 1)
    assert.equal(window.runs, 1)
    assert.equal(doc.querySelector('img'), null)
    window.close()
})
