import { escapeHtml } from './mailExportHelpers.js'

export const MAX_XML_BYTES = 5 * 1024 * 1024
export const MAX_FEED_ITEMS = 200

function checkSize(xml) {
    if (typeof xml !== 'string' || xml.length > MAX_XML_BYTES ||
        new TextEncoder().encode(xml).length > MAX_XML_BYTES) {
        throw new RangeError('XML exceeds 5 MB')
    }
}

// Also check escaped markup, CDATA and extensions outside the displayed items.
function rejectActiveText(value) {
    if (/<\s*(?:\/\s*)?(?:[\w.-]+:)?script\b/i.test(value) ||
        /<[^<>]*[\s/:]on[a-z][\w.-]*\s*=/i.test(value)) {
        throw new Error('Unsafe markup')
    }
}

function checkElement(element) {
    if (/^(script|on[a-z]+)$/i.test(element.localName)) throw new Error('Unsafe element')
    for (const attr of element.attributes) {
        if (/^on/i.test(attr.localName)) throw new Error('Unsafe attribute')
        rejectActiveText(attr.value)
    }
}

function parseXml(xml) {
    checkSize(xml)
    if (/<!\s*(doctype|entity)\b|<\?(?!xml\s)/i.test(xml)) throw new Error('Unsafe XML declaration')
    rejectActiveText(xml)
    const doc = new DOMParser().parseFromString(xml, 'application/xml')
    if (!doc.documentElement || doc.getElementsByTagNameNS('*', 'parsererror').length) {
        throw new Error('Invalid XML')
    }
    const walker = doc.createTreeWalker(doc)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (node.nodeType === 1) checkElement(node)
        if (node.nodeType === 3 || node.nodeType === 4) rejectActiveText(node.data)
    }
    return doc.documentElement
}

// Only extract text. Template contents stay inert, including images and frames.
// Keep paragraph breaks in both Atom XHTML and escaped RSS descriptions.
function plainText(value) {
    if (!value) return ''
    let text = value
    if (/[<&]/.test(value)) {
        const template = document.createElement('template')
        template.innerHTML = value
        for (const element of template.content.querySelectorAll('*')) {
            checkElement(element)
            if (element.matches('style, iframe, object, embed, template, noscript, svg, math')) {
                element.remove()
            } else if (element.matches('br, p, div, li, blockquote, h1, h2, h3, h4, h5, h6')) {
                element.before('\n')
                element.after('\n')
            }
        }
        text = template.content.textContent
        rejectActiveText(text)
    }
    return text.replace(/[^\S\n]+/g, ' ').replace(/ *\n[ \n]*/g, '\n').trim()
}

function children(node, name) {
    return Array.from(node.children).filter(child => child.localName === name)
}

function field(node, name) {
    return children(node, name)[0]?.textContent.trim() || ''
}

function bodyText(node, name) {
    const body = children(node, name)[0]
    if (!body) return ''
    if (!body.childElementCount) return plainText(body.textContent)
    // Preserve real XHTML boundaries without interpreting CDATA as an HTML comment.
    return plainText(Array.from(body.childNodes, child =>
        child.nodeType === 1 ? child.outerHTML : child.textContent).join(''))
}

export function feedUrl(value, base) {
    if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) return ''
    try {
        const url = new URL(value.trim(), base || undefined)
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return ''
        return url.href
    } catch {
        return ''
    }
}

function subscriptionUrl(value) {
    return feedUrl(value).split('#')[0]
}

function atomLink(node, rel) {
    return children(node, 'link').find(link =>
        link.hasAttribute('href') && (link.getAttribute('rel') || 'alternate') === rel
    )?.getAttribute('href')
}

function dateString(value) {
    const time = Date.parse(value)
    return Number.isFinite(time) ? new Date(time).toISOString() : ''
}

// Stable local identity for entries that supply neither an identifier nor a link.
function fingerprint(text) {
    let hash = 2166136261
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619)
    return (hash >>> 0).toString(36)
}

export function parseFeed(xml, sourceUrl = '') {
    const root = parseXml(xml)
    const atom = root.localName === 'feed'
    const channel = atom ? root : root.localName === 'rss' && children(root, 'channel')[0]
    if (!channel) throw new Error('Expected RSS or Atom')
    const url = subscriptionUrl(sourceUrl || atomLink(channel, 'self'))
    const title = plainText(field(channel, 'title')) || url
    const channelBase = feedUrl(channel.getAttribute('xml:base'), url) || url
    const articles = []
    const ids = new Set()
    for (const item of children(channel, atom ? 'entry' : 'item')) {
        const external = field(item, atom ? 'id' : 'guid')
        const link = atom ? atomLink(item, 'alternate') :
            children(item, 'link').find(node => !node.hasAttribute('href'))?.textContent
        const permalink = !atom && children(item, 'guid')[0]?.getAttribute('isPermaLink') !== 'false'
        const base = feedUrl(item.getAttribute('xml:base'), channelBase) || channelBase
        const original = feedUrl(link?.trim(), base) || (permalink ? feedUrl(external) : '')
        const full = bodyText(item, atom ? 'content' : 'encoded')
        const text = full || bodyText(item, atom ? 'summary' : 'description')
        const headline = plainText(field(item, 'title'))
        const publishedAt = dateString(field(item, atom ? 'published' : 'pubDate') ||
            field(item, atom ? 'updated' : 'date'))
        if (!headline && !text && !original) continue
        const id = external || original || 'local:' + fingerprint(JSON.stringify([headline, publishedAt, text]))
        if (ids.has(id)) continue
        ids.add(id)
        articles.push({
            id, title: headline || text.slice(0, 100) || original, url: original,
            text, publishedAt, summary: !full && !!text, read: false, starred: false,
        })
        if (articles.length === MAX_FEED_ITEMS) break
    }
    return { url, title, articles }
}

export function importOpml(xml) {
    const root = parseXml(xml)
    const body = root.localName === 'opml' && children(root, 'body')[0]
    if (!body) throw new Error('Expected OPML')
    const feeds = new Map()
    for (const outline of body.querySelectorAll('outline')) {
        const url = subscriptionUrl(outline.getAttribute('xmlUrl') || outline.getAttribute('xmlurl'))
        if (!url || feeds.has(url)) continue
        const title = plainText(outline.getAttribute('title') || outline.getAttribute('text')) || url
        feeds.set(url, { url, title, articles: [] })
    }
    return [...feeds.values()]
}

export function exportOpml(feeds) {
    const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<opml version="2.0">',
        '  <head><title>guvercin</title></head>', '  <body>']
    for (const feed of feeds) {
        const url = subscriptionUrl(feed.url)
        if (!url) continue
        const title = escapeHtml((feed.title || url).replace(/[\x00-\x1f]/g, ' '))
        lines.push(`    <outline type="rss" text="${title}" title="${title}" xmlUrl="${escapeHtml(url)}"/>`)
    }
    lines.push('  </body>', '</opml>')
    const xml = lines.join('\n')
    checkSize(xml)
    return xml
}

// A subscription-only OPML import never replaces downloaded data. Refresh by
// source + id, retaining old flags and giving saved articles priority at the cap.
export function mergeFeeds(current, incoming) {
    const feeds = new Map(current.map(feed => [feed.url, feed]))
    for (const feed of incoming) {
        const url = subscriptionUrl(feed.url)
        if (!url) throw new Error('Missing feed URL')
        const previous = feeds.get(url)
        if (previous && !feed.articles.length) continue
        const old = new Map(previous?.articles.map(article => [article.id, article]))
        const fresh = feed.articles.map(article => {
            const saved = old.get(article.id)
            old.delete(article.id)
            return saved ? { ...article, read: saved.read, starred: saved.starred } : article
        })
        const all = [...fresh, ...old.values()]
        const articles = all.length <= MAX_FEED_ITEMS ? all : [
            ...all.filter(a => a.starred), ...all.filter(a => !a.starred),
        ].slice(0, MAX_FEED_ITEMS)
        feeds.set(url, { url, title: feed.title || previous?.title || url, articles })
    }
    return [...feeds.values()]
}

function storageKey(accountId) {
    if (accountId == null || !String(accountId).trim()) throw new Error('Missing account')
    return 'guvercin_rss_v1_' + accountId
}

export function loadFeeds(accountId) {
    const raw = localStorage.getItem(storageKey(accountId))
    if (raw === null) return []
    const feeds = JSON.parse(raw)
    if (!Array.isArray(feeds)) throw new Error('Invalid feed storage')
    return feeds.map(feed => {
        if (!subscriptionUrl(feed.url) || typeof feed.title !== 'string' || !Array.isArray(feed.articles)) {
            throw new Error('Invalid stored feed')
        }
        const articles = feed.articles.slice(0, MAX_FEED_ITEMS).map(article => {
            if (typeof article.id !== 'string' || typeof article.title !== 'string' ||
                typeof article.text !== 'string') throw new Error('Invalid stored article')
            return {
                ...article, url: feedUrl(article.url), publishedAt: dateString(article.publishedAt),
                read: article.read === true, starred: article.starred === true,
            }
        })
        return { url: subscriptionUrl(feed.url), title: feed.title, articles }
    })
}

// One atomic write. Let quota/privacy errors reach the UI before updating state.
export function saveFeeds(accountId, feeds) {
    localStorage.setItem(storageKey(accountId), JSON.stringify(feeds))
}

// Demo changes live only for this page, never in the real account's storage.
const demoAccounts = new Map()

export function loadDemoFeeds(accountId) {
    return demoAccounts.get(accountId) ?? [
        parseFeed(`<rss version="2.0"><channel><title>Field Notes</title>
            <item><title>Swifts over the Bosphorus</title><guid>swifts</guid>
                <pubDate>Fri, 12 Jun 2026 06:00:00 GMT</pubDate>
                <link>https://example.org/swifts</link>
                <description>At sunrise, the first swifts traced the ferry route. By the time the boats left the pier, the whole flock was airborne.</description>
            </item>
            <item><title>A pocket bird guide</title><guid>guide</guid>
                <pubDate>Wed, 10 Jun 2026 12:00:00 GMT</pubDate>
                <description>Start with a silhouette. Sketch the wings and tail before reaching for the colour chart.</description>
            </item>
        </channel></rss>`, 'https://example.org/field.xml'),
        parseFeed(`<feed><title>Studio Journal</title>
            <entry><id>paper</id><title>Making a folded map</title>
                <updated>2026-06-11T15:00:00Z</updated>
                <content type="html"><![CDATA[<p>Fold a sheet of paper into quarters. Draw a different part of your neighbourhood in each square.</p><p>Unfold it and connect the streets from memory.</p>]]></content>
            </entry>
        </feed>`, 'https://example.com/journal.atom'),
    ]
}

export function saveDemoFeeds(accountId, feeds) {
    demoAccounts.set(accountId, feeds)
}
