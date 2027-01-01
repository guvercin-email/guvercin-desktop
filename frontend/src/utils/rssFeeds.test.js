import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import {
    MAX_XML_BYTES, exportOpml, feedUrl, importOpml, loadDemoFeeds, loadFeeds,
    mergeFeeds, parseFeed, saveDemoFeeds, saveFeeds,
} from './rssFeeds.js'

const { window } = new JSDOM('', { url: 'https://example.test' })
globalThis.DOMParser = window.DOMParser
globalThis.document = window.document
globalThis.localStorage = window.localStorage
test.after(() => window.close())

const url = 'https://example.org/news/rss'
const rss = items => `<rss version="2.0" xmlns:content="urn:content"><channel>
    <title>Science &amp; Nature</title>${items}</channel></rss>`
const entry = (id, title = 'Article ' + id) => `<item><guid>${id}</guid><title>${title}</title></item>`
const sample = () => parseFeed(rss(entry(1)), url)

test('RSS uses channel fields, GUIDs, encoded content, permalink defaults and UTC dates', () => {
    const feed = parseFeed(rss(`
        <item><title>Fish &amp; chips</title><guid>42</guid>
            <pubDate>Mon, 15 Jun 2026 12:30:00 +0300</pubDate>
            <link>../post?a=1&amp;b=2</link><description>Short</description>
            <content:encoded><![CDATA[<p>Full&nbsp;<b>text</b></p><p>Second &amp; last</p>
                <img src="https://tracker.invalid/pixel"><style>body{display:none}</style>]]></content:encoded>
        </item>
        <item><guid>https://example.com/story</guid><description>&lt;em&gt;Brief&lt;/em&gt;</description></item>
        <item><guid isPermaLink="false">https://example.org/id</guid><title>Only</title></item>
    `), url)
    assert.equal(feed.title, 'Science & Nature')
    assert.deepEqual(feed.articles[0], {
        id: '42', title: 'Fish & chips', text: 'Full text\nSecond & last',
        publishedAt: '2026-06-15T09:30:00.000Z', url: 'https://example.org/post?a=1&b=2',
        summary: false, read: false, starred: false,
    })
    assert.equal(feed.articles[1].summary, true)
    assert.equal(feed.articles[1].text, 'Brief')
    assert.equal(feed.articles[1].url, 'https://example.com/story')
    assert.equal(feed.articles[2].url, '')
    assert.equal(document.querySelector('img'), null)
})

test('namespaced Atom handles self, alternate, XHTML, dates and summary fallback', () => {
    const feed = parseFeed(`<a:feed xmlns:a="http://www.w3.org/2005/Atom">
        <a:title>Notebook</a:title><a:link rel="self" href="${url}"/>
        <a:entry xml:base="https://example.net/stories/"><a:id>tag:post,1</a:id>
            <a:link rel="enclosure" href="sound"/><a:link href="hello"/>
            <a:title>Hello</a:title><a:published>2026-02-01T10:00:00Z</a:published>
            <a:updated>2026-03-02T12:00:00Z</a:updated>
            <a:content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>First</p><p>Next</p></div></a:content>
        </a:entry>
        <a:entry><a:summary type="html">&lt;b&gt;News&lt;/b&gt;</a:summary>
            <a:updated>2026-01-02</a:updated><a:link rel="alternate" href="/two"/></a:entry>
    </a:feed>`)
    assert.equal(feed.url, url)
    const [first, second] = feed.articles
    assert.equal(first.id, 'tag:post,1')
    assert.equal(first.url, 'https://example.net/stories/hello')
    assert.equal(first.text, 'First\nNext')
    assert.match(first.publishedAt, /^2026-02-01/)
    assert.equal(second.id, 'https://example.org/two')
    assert.equal(second.title, 'News')
    assert.equal(second.summary, true)
    assert.match(second.publishedAt, /^2026-01-02/)
})

test('missing IDs have deterministic fallbacks, duplicate and empty entries are skipped', () => {
    const xml = rss('<item/><item><title>A</title><pubDate>bad</pubDate></item>' +
        '<item><title>A</title></item>' + entry(5) + entry(5, 'duplicate'))
    const { articles } = parseFeed(xml)
    assert.equal(articles.length, 2)
    assert.equal(articles[0].publishedAt, '')
    assert.equal(articles[0].id, parseFeed(xml).articles[0].id)
    assert.equal(articles[1].title, 'Article 5')
})

test('rejects malformed, unrelated and entity-bearing documents before use', () => {
    for (const xml of ['', '<rss/>', '<feed>', '<html/>', '<rss><channel></rss>',
        '<!DOCTYPE feed [<!ENTITY x SYSTEM "file:///etc/hosts">]><feed>&x;</feed>',
        '<?xml-stylesheet href="https://example.com" ?><feed/>']) {
        assert.throws(() => parseFeed(xml))
    }
    assert.throws(() => importOpml('<!DOCTYPE opml><opml><body/></opml>'))
    assert.throws(() => importOpml('<feed/>'))
    assert.throws(() => importOpml('<opml/>'))
})

test('rejects active XML, CDATA and entity-escaped markup anywhere, including after the cap', () => {
    for (const unsafe of [
        '<ScRiPt/>', '<x:script xmlns:x="urn:x"/>', '<onload/>', '<img oNeRrOr="bad"/>',
        '<![CDATA[<svg/onload=alert(1)>]]>', '&lt;img src="x" onclick=&quot;x&quot;&gt;',
        '&#60;script&#62;bad&#60;/script&#62;', '<![CDATA[<script src="data:,"></script>]]>',
    ]) {
        assert.throws(() => parseFeed(rss(`<item><description>${unsafe}</description></item>`)), /Unsafe/)
    }
    assert.throws(() => parseFeed(rss(entry(1).repeat(201) + '<item onclick="x"/>')))
    assert.throws(() => importOpml('<opml><body><outline onfocus="bad"/></body></opml>'))
    assert.throws(() => importOpml('<opml><body><outline text="&lt;script&gt;"/></body></opml>'))
})

test('caps bytes before parsing, including multi-byte XML, and returns at most 200 unique articles', () => {
    assert.equal(MAX_XML_BYTES, 5 * 1024 * 1024)
    const oversized = 'ö'.repeat(MAX_XML_BYTES / 2 + 1)
    assert.throws(() => parseFeed(oversized), RangeError)
    assert.throws(() => importOpml(oversized), RangeError)
    const items = Array.from({ length: 210 }, (_, i) => entry(i)).join('')
    const articles = parseFeed(rss(items)).articles
    assert.equal(articles.length, 200)
    assert.equal(articles.at(-1).id, '199')
    const atom = parseFeed('<feed>' + Array.from({ length: 204 }, (_, i) =>
        `<entry><title>${i}</title></entry>`).join('') + '</feed>')
    assert.equal(atom.articles.length, 200)
})

test('only allows web links, without credentials or control characters', () => {
    for (const bad of ['javascript:alert(1)', 'data:text/plain,test', 'file:///tmp/a', 'mailto:a@b',
        'https://user:pass@example.org', 'java\nscript:test', null, '/relative']) {
        assert.equal(feedUrl(bad), '')
    }
    assert.equal(feedUrl('HTTP://EXAMPLE.ORG'), 'http://example.org/')
    const { articles } = parseFeed(rss('<item><link>javascript:bad</link><title>Blocked</title></item>'), url)
    assert.equal(articles[0].url, '')
})

test('OPML flattens folders, skips invalid outlines, deduplicates and escapes attributes', () => {
    const feeds = importOpml(`<opml version="2.0"><head/><body><outline text="Folder">
        <outline text="News &amp; &quot;Notes&quot;" xmlUrl="${url}?a=1&amp;b=2"/>
        <outline title="Duplicate" xmlUrl="${url}?a=1&amp;b=2#fragment"/>
        <outline title="Second" type="atom" xmlUrl="http://example.com"/>
        <outline xmlUrl="javascript:bad"/><outline htmlUrl="https://example.net"/>
    </outline></body></opml>`)
    assert.deepEqual(feeds, [
        { url: url + '?a=1&b=2', title: 'News & "Notes"', articles: [] },
        { url: 'http://example.com/', title: 'Second', articles: [] },
    ])
    const xml = exportOpml(feeds)
    assert.match(xml, /<opml version="2.0">/)
    assert.match(xml, /News &amp; &quot;Notes&quot;/)
    assert.deepEqual(importOpml(xml), feeds)
    assert.doesNotMatch(exportOpml([sample()]), /Article 1/)
    assert.deepEqual(importOpml(exportOpml([])), [])
})

test('refresh preserves read and star flags per feed, archived items and subscription metadata', () => {
    const current = sample()
    Object.assign(current.articles[0], { read: true, starred: true })
    const second = { ...sample(), url: 'https://example.net/' }
    const fresh = parseFeed(rss(entry(1, 'Revised') + entry(2)), url)
    const merged = mergeFeeds([current, second], [fresh, fresh])
    assert.equal(merged.length, 2)
    assert.equal(merged[0].articles.length, 2)
    assert.deepEqual(merged[0].articles[0], { ...current.articles[0], title: 'Revised' })
    assert.equal(merged[1].articles[0].read, false)
    assert.equal(current.articles[0].title, 'Article 1')
    assert.deepEqual(mergeFeeds(merged, importOpml(exportOpml(merged))), merged)
    assert.throws(() => mergeFeeds(merged, [{ url: 'file:///bad', articles: [] }]))
    const many = parseFeed(rss(Array.from({ length: 200 }, (_, i) => entry(i + 10)).join('')), url)
    const articles = mergeFeeds([current], [many])[0].articles
    assert.equal(articles.length, 200)
    assert.ok(articles.some(a => a.id === '1' && a.starred))
})

test('storage isolates accounts and revalidates links when loading', () => {
    const feeds = [sample()]
    Object.assign(feeds[0].articles[0], { read: true, starred: true })
    saveFeeds(1, feeds)
    assert.deepEqual(loadFeeds('1'), feeds)
    assert.deepEqual(loadFeeds(2), [])
    feeds[0].articles[0].url = 'javascript:bad'
    saveFeeds(2, feeds)
    assert.equal(loadFeeds(2)[0].articles[0].url, '')
    assert.throws(() => loadFeeds(null))
    assert.throws(() => saveFeeds(' ', []))
    saveFeeds(3, [{ title: 'Invalid' }])
    assert.throws(() => loadFeeds(3))
})

test('offline demo samples and edits never share real account storage', () => {
    const before = localStorage.length
    const samples = loadDemoFeeds(1)
    assert.equal(samples.length, 2)
    assert.ok(samples.every(feed => feed.articles.length))
    saveDemoFeeds(1, [])
    assert.deepEqual(loadDemoFeeds(1), [])
    assert.deepEqual(loadDemoFeeds(2), samples)
    assert.equal(localStorage.length, before)
})
