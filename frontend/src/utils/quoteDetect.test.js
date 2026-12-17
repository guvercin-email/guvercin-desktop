import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import {
  QUOTE_FOLD_CLASS,
  SIGNATURE_FOLD_CLASS,
  foldHtmlQuotes,
  foldQuotesInDocument,
  isQuoteHeader,
  splitPlainQuote,
} from './quoteDetect.js'

const { DOMParser } = new JSDOM('').window

function fold(html, options = {}) {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const result = foldQuotesInDocument(doc, options)
  const details = Array.from(doc.querySelectorAll(`details.${QUOTE_FOLD_CLASS}`))
  const quoteFold = details.find((el) => !el.classList.contains(SIGNATURE_FOLD_CLASS)) || null
  return { doc, result, details, quoteFold }
}

function visibleText(doc) {
  const clone = doc.body.cloneNode(true)
  clone.querySelectorAll('details').forEach((el) => el.remove())
  return clone.textContent.replace(/\s+/g, ' ').trim()
}

function assertLossless(text) {
  const split = splitPlainQuote(text)
  assert.equal(split.main + split.signature + split.quote, text)
  return split
}

// ---------------------------------------------------------------- plain text

test('plain: trailing ">" block after an EN Gmail header folds', () => {
  const text = 'Sounds good, see you then.\n\nOn Mon, Jun 3, 2024 at 10:00 AM Ada Lovelace <ada@example.com> wrote:\n> Shall we meet at 3?\n> Ada\n'
  const split = assertLossless(text)
  assert.equal(split.hasFold, true)
  assert.equal(split.main, 'Sounds good, see you then.\n\n')
  assert.match(split.quote, /^On Mon/)
  assert.match(split.quote, /> Ada\n$/)
})

test('plain: EN header wrapped over two lines is pulled into the quote', () => {
  const text = 'Thanks!\n\nOn Mon, Jun 3, 2024 at 10:00 AM Ada Lovelace <\nada@example.com> wrote:\n\n> Original\n'
  const split = assertLossless(text)
  assert.equal(split.main, 'Thanks!\n\n')
  assert.match(split.quote, /^On Mon/)
})

test('plain: TR "tarihinde ... yazdı:" header', () => {
  const text = 'Tamamdır, teşekkürler.\n\n3 Haz 2024 Pzt, 10:00 tarihinde Ayşe Yılmaz <ayse@example.com> şunu yazdı:\n> Toplantı saat 3te mi?\n'
  const split = assertLossless(text)
  assert.equal(split.hasFold, true)
  assert.equal(split.main, 'Tamamdır, teşekkürler.\n\n')
  assert.match(split.quote, /tarihinde/)
})

test('plain: DE "Am ... schrieb ...:" header', () => {
  const text = 'Passt, bis dann.\n\nAm Mo., 3. Juni 2024 um 10:00 Uhr schrieb Max Muster <max@example.com>:\n> Treffen um 15 Uhr?\n'
  const split = assertLossless(text)
  assert.equal(split.main, 'Passt, bis dann.\n\n')
  assert.match(split.quote, /^Am Mo\./)
})

test('plain: bare trailing ">" block with no header', () => {
  const text = 'Agreed.\n\n> first line\n>\n> > older line\n'
  const split = assertLossless(text)
  assert.equal(split.main, 'Agreed.\n\n')
  assert.equal(split.quote, '> first line\n>\n> > older line\n')
})

test('plain: interleaved inline replies are not folded', () => {
  const text = '> Can you come?\nYes.\n> What time?\nAround 3.\n'
  const split = assertLossless(text)
  assert.equal(split.hasFold, false)
  assert.equal(split.main, text)
})

test('plain: Outlook "-----Original Message-----" separator', () => {
  const text = 'Approved.\r\n\r\n-----Original Message-----\r\nFrom: Bob <bob@example.com>\r\nSent: Monday, June 3, 2024 10:00 AM\r\nTo: Me <me@example.com>\r\nSubject: Budget\r\n\r\nPlease approve.\r\n'
  const split = assertLossless(text)
  assert.equal(split.main, 'Approved.\r\n\r\n')
  assert.match(split.quote, /^-----Original Message-----/)
})

test('plain: Outlook underscore rule + From/Sent/To block', () => {
  const text = 'See attached.\n\n________________________________\nFrom: Bob <bob@example.com>\nSent: Monday, June 3, 2024 10:00\nTo: Me\nSubject: Report\n\nCan you send the report?\n'
  const split = assertLossless(text)
  assert.equal(split.main, 'See attached.\n\n')
  assert.match(split.quote, /^_{10,}/)
})

test('plain: German Outlook header block (Von/Gesendet/An)', () => {
  const text = 'Erledigt.\n\nVon: Max <max@example.com>\nGesendet: Montag, 3. Juni 2024 10:00\nAn: Ich\nBetreff: Aufgabe\n\nBitte erledigen.\n'
  const split = assertLossless(text)
  assert.equal(split.main, 'Erledigt.\n\n')
  assert.match(split.quote, /^Von:/)
})

test('plain: "-- " signature is split off on its own', () => {
  const text = 'Hello there.\n\n-- \nAda Lovelace\nAnalytical Engines Ltd.\n'
  const split = assertLossless(text)
  assert.equal(split.hasFold, true)
  assert.equal(split.main, 'Hello there.\n\n')
  assert.equal(split.signature, '-- \nAda Lovelace\nAnalytical Engines Ltd.\n')
  assert.equal(split.quote, '')
})

test('plain: signature followed by quoted history', () => {
  const text = 'Yes.\n-- \nAda\n\nOn Tue, Jun 4, 2024 at 9:00 AM Bob <bob@example.com> wrote:\n> Ready?\n'
  const split = assertLossless(text)
  assert.equal(split.main, 'Yes.\n')
  assert.equal(split.signature, '-- \nAda\n\n')
  assert.match(split.quote, /^On Tue/)
})

test('plain: mobile footer counts as a signature', () => {
  const text = 'On my way.\n\nSent from my iPhone\n\n> Where are you?\n'
  const split = assertLossless(text)
  assert.equal(split.main, 'On my way.\n\n')
  assert.equal(split.signature, 'Sent from my iPhone\n\n')
  assert.equal(split.quote, '> Where are you?\n')
})

test('plain SAFETY: a fully quoted body is never hidden', () => {
  const text = 'On Mon, Jun 3, 2024 at 10:00 AM Ada <ada@example.com> wrote:\n> Everything here is quoted.\n> Still quoted.\n'
  const split = assertLossless(text)
  assert.equal(split.hasFold, false)
  assert.equal(split.main, text)
})

test('plain SAFETY: whitespace/punctuation before the quote does not count as content', () => {
  for (const text of ['\n\n> only quote\n', '...\n\n> only quote\n', '-- \nSig only\n']) {
    const split = assertLossless(text)
    assert.equal(split.hasFold, false, JSON.stringify(text))
    assert.equal(split.main, text)
  }
})

test('plain: prose mentioning "wrote" is not a quote header', () => {
  assert.equal(isQuoteHeader('I wrote the report on Monday and sent it.'), false)
  assert.equal(isQuoteHeader('On second thought, the plan I wrote:'), true)
  const text = 'On Monday I wrote: the plan is final.\nNothing quoted here.\n'
  assert.equal(splitPlainQuote(text).hasFold, false)
})

test('plain: empty and non-string input are handled', () => {
  assert.deepEqual(splitPlainQuote(''), { main: '', signature: '', quote: '', hasFold: false })
  assert.deepEqual(splitPlainQuote(null), { main: '', signature: '', quote: '', hasFold: false })
})

// ---------------------------------------------------------------------- HTML

test('html: Gmail div.gmail_quote folds into <details>', () => {
  const { result, quoteFold, doc } = fold(`
    <div dir="ltr">Sounds good!</div><br>
    <div class="gmail_quote"><div dir="ltr" class="gmail_attr">On Mon, Jun 3, 2024 at 10:00 AM Ada &lt;ada@example.com&gt; wrote:<br></div>
    <blockquote class="gmail_quote" style="margin:0 0 0 .8ex">Shall we meet?</blockquote></div>`)
  assert.equal(result.quote, true)
  assert.ok(quoteFold.querySelector('div.gmail_quote'))
  assert.match(quoteFold.querySelector('summary').textContent, /Show quoted text/)
  assert.equal(visibleText(doc), 'Sounds good!')
  assert.match(doc.body.textContent, /Shall we meet\?/, 'quoted text stays in the DOM')
  assert.ok(doc.getElementById('guv-quote-fold-style'))
})

test('html: Gmail gmail_quote_container (new markup) folds as one block', () => {
  const { quoteFold, details } = fold(`<div>Reply</div>
    <div class="gmail_quote gmail_quote_container"><div class="gmail_attr">On Mon, Ada wrote:</div>
    <blockquote class="gmail_quote">Old <div class="gmail_quote">older</div></blockquote></div>`)
  assert.equal(details.length, 1)
  assert.ok(quoteFold.querySelector('.gmail_quote_container'))
})

test('html: Outlook web #divRplyFwdMsg folds from the <hr> through the original body', () => {
  const { result, quoteFold, doc } = fold(`
    <div>Approved, thanks.</div>
    <div id="appendonsend"></div>
    <hr style="display:inline-block;width:98%" tabindex="-1">
    <div id="divRplyFwdMsg" dir="ltr"><b>From:</b> Bob<br><b>Sent:</b> Monday<br><b>To:</b> Me<br><b>Subject:</b> Budget</div>
    <div>Please approve the budget.</div>`)
  assert.equal(result.quote, true)
  assert.ok(quoteFold.querySelector('hr'))
  assert.ok(quoteFold.querySelector('#divRplyFwdMsg'))
  assert.equal(visibleText(doc), 'Approved, thanks.')
})

test('html: Outlook desktop border-top separator folds the rest of WordSection1', () => {
  const { result, doc } = fold(`
    <div class="WordSection1"><p class="MsoNormal">Done.</p>
    <div><div style="border:none;border-top:solid #E1E1E1 1.0pt;padding:3.0pt 0in 0in 0in">
      <p class="MsoNormal"><b>From:</b> Bob &lt;bob@example.com&gt;<br><b>Sent:</b> Monday<br><b>To:</b> Me<br><b>Subject:</b> Task</p>
    </div></div>
    <p class="MsoNormal">Can you do the task?</p></div>`)
  assert.equal(result.quote, true)
  assert.equal(visibleText(doc), 'Done.')
})

test('html: Apple Mail blockquote[type=cite] with attribution inside', () => {
  const { result, doc } = fold(`<div>Great, thanks!</div><div><br><blockquote type="cite"><div>On Jun 3, 2024, at 10:00, Ada &lt;ada@example.com&gt; wrote:</div><br class="Apple-interchange-newline"><div>Original text</div></blockquote></div>`)
  assert.equal(result.quote, true)
  assert.equal(visibleText(doc), 'Great, thanks!')
})

test('html: Apple Mail attribution outside the blockquote is folded too', () => {
  const { quoteFold, doc } = fold(`<div>Yes.</div><div>On Jun 3, 2024, at 10:00, Ada wrote:</div><br><blockquote type="cite">Original</blockquote>`)
  assert.match(quoteFold.textContent, /Ada wrote:/)
  assert.equal(visibleText(doc), 'Yes.')
})

test('html: Thunderbird moz-cite-prefix + cite blockquote (localized DE prefix)', () => {
  const { result, quoteFold, doc } = fold(`<p>Klingt gut.</p><div class="moz-cite-prefix">Am 03.06.24 um 10:00 schrieb Max:<br></div><blockquote type="cite" cite="mid:1@example.com">Treffen?</blockquote>`)
  assert.equal(result.quote, true)
  assert.ok(quoteFold.querySelector('.moz-cite-prefix'))
  assert.equal(visibleText(doc), 'Klingt gut.')
})

test('html: Thunderbird moz-cite-prefix with a TR attribution', () => {
  const { quoteFold, doc } = fold(`<p>Tamam.</p><div class="moz-cite-prefix">3.06.2024 10:00 tarihinde Ayşe şunu yazdı:<br></div><blockquote type="cite">Uygun mu?</blockquote>`)
  assert.ok(quoteFold)
  assert.equal(visibleText(doc), 'Tamam.')
})

test('html: Yahoo yahoo_quoted folds', () => {
  const { result, doc } = fold(`<div class="ydp1"><div>See you there.</div></div><div id="yahoo_quoted_1234" class="yahoo_quoted"><div>On Monday, June 3, 2024, 10:00 AM, Ada wrote:</div><div>Party at 8</div></div>`)
  assert.equal(result.quote, true)
  assert.equal(visibleText(doc), 'See you there.')
})

test('html: interleaved reply after a blockquote keeps the quotes visible', () => {
  const { result } = fold(`<div>Answers inline:</div><blockquote type="cite">Question one?</blockquote><div>Answer one.</div><blockquote type="cite">Question two?</blockquote><div>Answer two.</div>`)
  assert.equal(result.quote, false)
})

test('html SAFETY: a body that is only a quote is never folded', () => {
  for (const html of [
    '<div class="gmail_quote"><div class="gmail_attr">On Mon, Ada wrote:</div><blockquote>All of it</blockquote></div>',
    '<style>p{color:red}</style><br><blockquote type="cite">Only quoted</blockquote>',
    '<hr><div id="divRplyFwdMsg"><b>From:</b> Bob</div><div>Forwarded body</div>',
  ]) {
    const { result, details } = fold(html)
    assert.equal(result.quote, false, html)
    assert.equal(details.length, 0, html)
  }
})

test('html SAFETY: an image above the quote counts as content', () => {
  const { result } = fold('<img src="data:image/png;base64,AA=="><blockquote type="cite">Quoted</blockquote>')
  assert.equal(result.quote, true)
})

test('html: sender signature folds separately and localized labels are used', () => {
  const { result, details } = fold(
    '<div>Hi Bob, see you Monday.</div><div class="gmail_signature">Ada Lovelace<br>CEO</div>',
    { showSignatureLabel: 'İmzayı göster', hideSignatureLabel: 'İmzayı gizle' },
  )
  assert.equal(result.signatures, 1)
  assert.ok(details[0].classList.contains(SIGNATURE_FOLD_CLASS))
  assert.match(details[0].querySelector('summary').textContent, /İmzayı göster/)
})

test('html SAFETY: a signature-only body is not folded', () => {
  const { result } = fold('<div class="gmail_signature">Ada Lovelace</div>')
  assert.equal(result.signatures, 0)
})

test('html: folding is idempotent on the same document', () => {
  const doc = new DOMParser().parseFromString('<div>Reply</div><blockquote type="cite">Old</blockquote>', 'text/html')
  assert.equal(foldQuotesInDocument(doc).quote, true)
  assert.equal(foldQuotesInDocument(doc).quote, false)
  assert.equal(doc.querySelectorAll('details').length, 1)
})

test('foldHtmlQuotes returns folded markup and leaves unfoldable input untouched', () => {
  const html = '<!DOCTYPE html><html><body><div>Reply</div><blockquote type="cite">Old</blockquote></body></html>'
  const out = foldHtmlQuotes(html, { DOMParser })
  assert.match(out, /^<!DOCTYPE html>/)
  assert.match(out, /<details class="guv-quote-fold">/)
  assert.match(out, /Old/)
  const plain = '<div>Nothing quoted here</div>'
  assert.equal(foldHtmlQuotes(plain, { DOMParser }), plain)
  assert.equal(foldHtmlQuotes('', { DOMParser }), '')
  assert.equal(foldHtmlQuotes('<b>x</b>', { DOMParser: undefined }), '<b>x</b>')
})
