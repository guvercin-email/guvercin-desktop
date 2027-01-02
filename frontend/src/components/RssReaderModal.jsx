import { useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { openExternalUrl } from '../utils/externalLinks.js'
import { createFocusTrap } from '../utils/focusTrap.js'
import {
    MAX_XML_BYTES, exportOpml, feedUrl, importOpml, loadDemoFeeds, loadFeeds,
    mergeFeeds, parseFeed, saveDemoFeeds, saveFeeds,
} from '../utils/rssFeeds.js'
import './RssReaderModal.css'

function downloadSubscriptions(feeds) {
    const blob = new Blob([exportOpml(feeds)], { type: 'text/x-opml;charset=utf-8' })
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = 'guvercin.opml'
    try {
        document.body.append(link)
        link.click()
    } finally {
        link.remove()
        setTimeout(() => URL.revokeObjectURL(link.href), 1000)
    }
}

export default function RssReaderModal({ open, accountId, demo = import.meta.env?.MODE === 'demo', onClose }) {
    if (!open || accountId == null || !String(accountId).trim()) return null
    return <Reader key={`${demo}:${accountId}`} {...{ accountId, demo, onClose }} />
}

function Reader({ accountId, demo, onClose }) {
    const { t, i18n } = useTranslation()
    const titleId = useId()
    const dialog = useRef(null)
    const opmlFile = useRef(null)
    const feedFile = useRef(null)
    const panel = useRef(null)
    const lastRow = useRef(null)
    const [feeds, setFeeds] = useState(() => {
        try {
            return demo ? loadDemoFeeds(accountId) : loadFeeds(accountId)
        } catch {
            return null
        }
    })
    const [filter, setFilter] = useState('all')
    const [selected, setSelected] = useState(null)
    const [mode, setMode] = useState('list')
    const [error, setError] = useState('')
    const [busy, setBusy] = useState(false)
    const close = useEffectEvent(() => onClose?.())

    useLayoutEffect(() => {
        const node = dialog.current
        const previous = document.activeElement
        if (node.showModal) node.showModal()
        else node.open = true
        const release = createFocusTrap(node, { onEscape: close })
        node.querySelector('button').focus()
        return () => {
            release()
            node.close?.()
            if (previous?.isConnected) previous.focus()
        }
    }, [])

    useLayoutEffect(() => {
        if (!panel.current) return
        if (mode === 'list' && lastRow.current) {
            lastRow.current.focus()
            return
        }
        panel.current.scrollTop = 0
        if (mode === 'add') panel.current.querySelector('input').focus()
        else if (mode !== 'list' || selected || !dialog.current.contains(document.activeElement)) {
            panel.current.focus()
        }
    }, [mode, selected, filter])

    const all = feeds ?? []
    const filters = { all: t('All'), unread: t('Unread'), starred: t('Starred') }
    const source = all.find(feed => feed.url === filter)
    const article = all.find(feed => feed.url === selected?.url)?.articles.find(a => a.id === selected.id)
    const visibleFeeds = source ? [source] : all
    const items = (mode === 'read' || mode === 'add' ? [] : visibleFeeds).flatMap(feed =>
        feed.articles.filter(a => (filter !== 'unread' || !a.read) && (filter !== 'starred' || a.starred))
            .map(item => ({ feed, item }))
    ).sort((a, b) => b.item.publishedAt.localeCompare(a.item.publishedAt))
    const date = new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium' })

    function showList(next) {
        setFilter(next)
        setMode('list')
        setSelected(null)
        setError('')
    }

    function commit(next) {
        try {
            if (demo) saveDemoFeeds(accountId, next)
            else saveFeeds(accountId, next)
            setFeeds(next)
            setError('')
            return true
        } catch {
            setError(t('Save failed'))
            return false
        }
    }

    function update(url, id, changes) {
        commit(all.map(feed => feed.url !== url ? feed : {
            ...feed,
            articles: feed.articles.map(item => item.id === id ? { ...item, ...changes } : item),
        }))
    }

    async function importFile(file, kind, address = '') {
        if (busy || (!file && kind !== 'add')) return
        if (file && file.size > MAX_XML_BYTES) {
            setError(t('XML files must be 5 MB or smaller.'))
            return
        }
        setBusy(true)
        setError('')
        try {
            const xml = file ? await file.text() : ''
            if (!dialog.current) return
            let incoming
            if (kind === 'opml') {
                incoming = importOpml(xml)
                if (!incoming.length) throw new Error('No subscriptions')
            } else {
                const feed = file ? parseFeed(xml, address) : { url: address, articles: [] }
                if (!feedUrl(feed.url)) {
                    setError(t('Enter a valid HTTP or HTTPS feed URL.'))
                    return
                }
                incoming = [feed]
            }
            const next = mergeFeeds(all, incoming)
            if (commit(next)) {
                showList(kind === 'opml' ? 'all' : feedUrl(incoming[0].url).split('#')[0])
                panel.current.focus()
            }
        } catch {
            setError(t('Import failed.'))
        } finally {
            setBusy(false)
        }
    }

    function fileChange(event, kind) {
        const input = event.currentTarget
        const file = input.files[0]
        input.value = ''
        void importFile(file, kind, source?.url)
    }

    const panelTitle = source?.title || filters[filter]
    const hint = t('Save a feed URL and load its articles from a local RSS or Atom XML file.')
    return (
        <dialog ref={dialog} className="rss-reader" aria-labelledby={titleId} aria-modal="true"
            onCancel={event => { event.preventDefault(); onClose?.() }}>
            <header className="rss-reader__header">
                <h2 id={titleId}>{t('RSS reader')}</h2>
                <button type="button" onClick={onClose}>{t('Close')}</button>
            </header>
            <div role="alert">{feeds === null ? t('Could not load saved feeds.') : error}</div>
            {feeds && <div className="rss-reader__columns" aria-busy={busy}>
                <nav aria-label={t('Feeds')}>
                    {Object.entries(filters).map(([key, label]) =>
                        <button key={key} aria-current={mode !== 'add' && filter === key}
                            onClick={() => showList(key)}>{label}</button>
                    )}
                    <h3>{t('Feeds')}</h3>
                    {feeds.map(feed => {
                        const unread = feed.articles.filter(a => !a.read).length
                        return (
                            <button key={feed.url} title={feed.url}
                                aria-label={feed.title + ', ' + t('{{unread}} unread', { unread })}
                                aria-current={mode !== 'add' && filter === feed.url}
                                onClick={() => showList(feed.url)}>
                                <bdi>{feed.title}</bdi>
                                <span aria-hidden="true">{unread}</span>
                            </button>
                        )
                    })}
                    <div className="rss-reader__tools">
                        <button className="rss-reader__primary" disabled={busy} onClick={() => {
                            setMode('add')
                            setSelected(null)
                            setError('')
                        }}>{t('Add feed')}</button>
                        <button disabled={busy} onClick={() => opmlFile.current.click()}>{t('Import OPML')}</button>
                        <input hidden type="file" accept=".opml,.xml,text/x-opml,text/xml,application/xml"
                            ref={opmlFile} onChange={event => fileChange(event, 'opml')} />
                        <button disabled={!feeds.length} onClick={() => {
                            try {
                                downloadSubscriptions(feeds)
                                setError('')
                            } catch {
                                setError(t('Export failed'))
                            }
                        }}>{t('Export OPML')}</button>
                    </div>
                </nav>
                <section tabIndex={-1} ref={panel} aria-label={t('Articles')}>
                    {mode === 'add' ? (
                        <form onSubmit={event => {
                            event.preventDefault()
                            const fields = event.currentTarget.elements
                            void importFile(fields.xml.files[0], 'add', fields.address.value.trim())
                        }}>
                            <h3>{t('Add feed')}</h3>
                            <p>{hint}</p>
                            <label>{t('Feed URL')}<input type="url" dir="ltr" name="address" /></label>
                            <label>{t('RSS or Atom file')}<input type="file" name="xml" accept=".rss,.xml,.atom" /></label>
                            <div className="rss-reader__actions">
                                <button className="rss-reader__primary" disabled={busy}>{t('Add')}</button>
                                <button type="button" onClick={() => showList(filter)}>{t('Cancel')}</button>
                            </div>
                        </form>
                    ) : mode === 'read' && article ? (
                        <article>
                            <div className="rss-reader__actions">
                                <button onClick={() => setMode('list')}>{t('Back')}</button>
                                <button disabled={busy} onClick={() => update(selected.url, article.id, { read: !article.read })}>
                                    {article.read ? t('Mark as unread') : t('Mark as read')}
                                </button>
                                <button disabled={busy} onClick={() => update(selected.url, article.id, { starred: !article.starred })}>
                                    {article.starred ? t('Unstar') : t('Star')}
                                </button>
                            </div>
                            <p className="rss-reader__meta">
                                <bdi>{selected.title}</bdi>
                                {article.publishedAt && <time dateTime={article.publishedAt}>{date.format(new Date(article.publishedAt))}</time>}
                                {article.summary && <span>{t('Summary')}</span>}
                            </p>
                            <h3 dir="auto">{article.title}</h3>
                            <p dir="auto" className="rss-reader__text">{article.text}</p>
                            {article.url && <button title={article.url} onClick={() =>
                                openExternalUrl(article.url, { throwOnError: true }).catch(() => setError(t('Something went wrong')))
                            }>{t('Open original')} · <bdi>{new URL(article.url).host}</bdi></button>}
                        </article>
                    ) : (
                        <>
                            <h3><bdi>{panelTitle}</bdi></h3>
                            {source && <>
                                <p className="rss-reader__meta"><bdi>{source.url}</bdi></p>
                                <div className="rss-reader__actions">
                                    {mode === 'remove' ? <>
                                        <p>{t('Remove this feed and its saved articles?')}</p>
                                        <button onClick={() => setMode('list')}>{t('Cancel')}</button>
                                        <button disabled={busy} onClick={() => {
                                            if (commit(feeds.filter(f => f !== source))) showList('all')
                                        }}>{t('Remove')}</button>
                                    </> : <>
                                        <button disabled={busy} onClick={() => feedFile.current.click()}>{t('Load XML')}</button>
                                        <input hidden type="file" accept=".rss,.xml,.atom" ref={feedFile}
                                            onChange={event => fileChange(event, 'feed')} />
                                        <button disabled={busy} onClick={() => setMode('remove')}>{t('Remove feed')}</button>
                                    </>}
                                </div>
                            </>}
                            {!items.length && <p>{!feeds.length || source ? hint : t('No articles')}</p>}
                            <ul>
                                {items.map(({ feed, item }) =>
                                    <li key={JSON.stringify([feed.url, item.id])}>
                                        <button className="rss-reader__row" disabled={busy}
                                            ref={selected?.url === feed.url && selected.id === item.id ? lastRow : null}
                                            onClick={() => {
                                                setSelected({ url: feed.url, id: item.id, title: feed.title })
                                                setMode('read')
                                                if (!item.read) update(feed.url, item.id, { read: true })
                                            }}>
                                            <span className="rss-reader__meta">
                                                <bdi>{feed.title}</bdi>
                                                {item.publishedAt && <time dateTime={item.publishedAt}>{date.format(new Date(item.publishedAt))}</time>}
                                                {!item.read && <strong>{t('Unread')}</strong>}
                                                {item.starred && <strong>{t('Starred')}</strong>}
                                            </span>
                                            <bdi>{item.title}</bdi>
                                            {item.text && <span dir="auto">{item.text.slice(0, 180)}</span>}
                                        </button>
                                    </li>
                                )}
                            </ul>
                        </>
                    )}
                </section>
            </div>}
        </dialog>
    )
}
