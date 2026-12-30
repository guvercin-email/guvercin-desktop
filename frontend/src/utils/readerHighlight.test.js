import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { parseSearchQuery } from './searchQuery.js'
import { findReaderMatches, highlightReaderMatches } from './readerHighlight.js'

function reader(html) {
    const { window } = new JSDOM(html)
    const scrolled = []
    window.HTMLElement.prototype.scrollIntoView = function (options) { scrolled.push([this, options]) }
    return { doc: window.document, body: window.document.body, scrolled }
}

test('literal, longest non-overlapping matches map folded ranges back to original text', () => {
    const text = '🕊️ I\u0307LETİM\t sıfırla / Şifre\u0301 / .*[x] / şifre'
    const hits = findReaderMatches(text, ['sifre', 'iletim', 'iletim sifirla', '.*[x]', '', 'Şifre'])
    assert.deepEqual(hits.map(({ start, end }) => text.slice(start, end)),
        ['I\u0307LETİM\t sıfırla', 'Şifre\u0301', '.*[x]', 'şifre'])
    assert.deepEqual(findReaderMatches('anything', [' ', '\u0307']), [])
    assert.deepEqual(findReaderMatches('aaaaa', ['aa']), [{ start: 0, end: 2 }, { start: 2, end: 4 }])
})

test('one hit spans inline formatting, preserving link identity, listeners and text after cleanup', () => {
    const { doc, body, scrolled } = reader('<p>one tes<strong>lim </strong><a href="#x">tutanağı</a> two teslim tutanağı</p>')
    const original = body.outerHTML
    const link = doc.querySelector('a')
    let clicks = 0
    link.addEventListener('click', () => clicks++)
    const session = highlightReaderMatches(doc, ['teslim tutanagi'])
    assert.equal(session.count, 2)
    assert.equal(session.index, 0)
    assert.deepEqual([...doc.querySelectorAll('mark[aria-current=true]')].map(m => m.textContent),
        ['tes', 'lim ', 'tutanağı'])
    assert.equal(scrolled.length, 1)
    assert.equal(scrolled[0][0].textContent, 'tes')
    assert.equal(scrolled[0][1].block, 'center')
    assert.equal(session.next().textContent, 'teslim tutanağı')
    assert.equal(doc.querySelectorAll('[aria-current=true]').length, 1)
    session.clear()
    assert.equal(body.outerHTML, original)
    assert.equal(link, doc.querySelector('a'))
    link.click()
    assert.equal(clicks, 1)
})

test('does not parse hostile text, use HTML setters, create elements from input or rewrite attributes', () => {
    const { doc, body } = reader('<p title="needle"></p><mark data-original>needle</mark>')
    const hostile = '<img src=x onerror="alert(1)"><script>boom()</script>'
    const target = doc.querySelector('p')
    target.textContent = hostile + ' needle'
    const original = body.outerHTML
    Object.defineProperty(doc.defaultView.Element.prototype, 'innerHTML', {
        set() { throw new Error('must never set HTML') },
    })
    const session = highlightReaderMatches(body, [hostile, 'needle'])
    assert.equal(session.count, 2)
    assert.equal(target.querySelector('mark').textContent, hostile)
    assert.equal(target.getAttribute('title'), 'needle')
    assert.equal(doc.querySelector('img,script,[onerror]'), null)
    session.clear()
    assert.equal(body.outerHTML, original)
})

test('skips hidden, inert and non-reader subtrees, including CSS-hidden descendants', () => {
    const { doc, body } = reader(`<style>.hidden{display:none} /* hit */</style>
        <script>hit</script><textarea>hit</textarea><button>hit</button><template>hit</template>
        <p hidden>hit</p><div inert>hit</div><span aria-hidden="true">hit</span><svg><text>hit</text></svg>
        <div class="hidden"><b>hit</b></div><span style="visibility:hidden">hit</span>
        <div>hi<br>t</div><p>hi</p><p>t</p><p id="visible">hit</p>`)
    const session = highlightReaderMatches(body, ['hit'])
    assert.equal(session.count, 1)
    assert.equal(doc.querySelector('mark').parentElement.id, 'visible')
})

test('uses only positive body terms, never scrolling for subject-only or negative hits', () => {
    const { body, scrolled } = reader('<p>invoice canceled</p>')
    const { positiveTerms } = parseSearchQuery('subject:invoice -text:canceled NOT invoice')
    const session = highlightReaderMatches(body, positiveTerms)
    assert.equal(session.count, 0)
    assert.equal(session.index, -1)
    assert.equal(session.next(), undefined)
    assert.equal(session.previous(), undefined)
    assert.deepEqual(scrolled, [])
})

test('starts with visible hits, opens folded quotes on navigation and wraps both ways', () => {
    const { body, scrolled } = reader('<details class="guv-quote-fold"><summary>hit</summary><p>old hit</p></details><p>new hit</p>')
    const changes = []
    const session = highlightReaderMatches(body, ['hit'], { onChange: (...args) => changes.push(args) })
    const quote = body.querySelector('details')
    assert.equal(session.count, 2)
    assert.equal(session.index, 1)
    assert.equal(quote.open, false)
    session.next()
    assert.equal(quote.open, true)
    assert.equal(session.index, 0)
    session.previous()
    assert.deepEqual(changes, [[2, 2], [1, 2], [2, 2]])
    assert.equal(scrolled.length, 3)
})

test('opens only the first matching quote when no match is visible', () => {
    const { body } = reader('<details>hit</details><details>hit</details>')
    highlightReaderMatches(body, ['hit'])
    assert.deepEqual([...body.querySelectorAll('details')].map(d => d.open), [true, false])
})

test('replaces sessions and removes F3, Shift+F3 and Escape listeners on cleanup', () => {
    const { doc, body, scrolled } = reader('<p>one two two two</p>')
    const key = (key, shiftKey = false) => doc.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown',
        { key, shiftKey, cancelable: true }))
    const old = highlightReaderMatches(doc, ['one'], { keyboardTarget: doc })
    const session = highlightReaderMatches(body, ['two'], { keyboardTarget: doc })
    old.clear()
    assert.equal(old.count, 0)
    assert.equal(body.querySelectorAll('mark').length, 3)
    assert.equal(key('F3', true), false)
    assert.equal(session.index, 2)
    key('F3')
    assert.equal(session.index, 0)
    assert.equal(key('Escape'), false)
    assert.equal(body.querySelector('mark'), null)
    assert.equal(key('F3'), true)
    assert.equal(scrolled.length, 4)
    assert.equal(session.count, 0)
    session.clear()
})
