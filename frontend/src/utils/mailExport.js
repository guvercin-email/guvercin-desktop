// Turning a message into files: plain text, HTML, .eml fallback, PDF,
// and printing. Used by the mail workspace's export and print actions.
import { downloadBlob, isNativeDownloadAvailable, sanitizeDownloadFilename, saveNativeDownload } from './api.js'
import { sanitizeMailHtml } from './externalLinks.js'

function sanitizeFileName(value) {
    return (value || 'message')
        .replace(/[<>:"/\\|?*\u0000-\u001F]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120) || 'message'
}

export function buildExportBaseName(mail, content) {
    const subject = sanitizeFileName(content?.subject || mail?.subject || 'message')
    const dateValue = content?.date || mail?.date || ''
    const parsedDate = Date.parse(dateValue)
    const datePart = Number.isFinite(parsedDate)
        ? new Date(parsedDate).toISOString().slice(0, 10)
        : 'mail'
    return `${subject}-${datePart}`
}

function escapeHtml(value) {
    return (value || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
}

function getMailSenderLabel(mail, content) {
    if (content?.from_name && content?.from_address) {
        return `${content.from_name} <${content.from_address}>`
    }
    if (content?.from_address) {
        return content.from_address
    }
    if (mail?.name && mail?.address) {
        return `${mail.name} <${mail.address}>`
    }
    return mail?.address || mail?.name || 'Unknown'
}

export function htmlToPlainText(html) {
    if (!html) return ''
    try {
        const doc = new DOMParser().parseFromString(html, 'text/html')
        return (doc.body?.textContent || '')
            .replace(/\u00a0/g, ' ')
            .replace(/\r/g, '')
            .replace(/\n{3,}/g, '\n\n')
            .trim()
    } catch {
        return html
    }
}

// Folded quotes and signatures (<details class="guv-quote-fold">, the plain
// text QuoteFold sections) start collapsed on screen. Paper and PDF have no
// toggle, so open every fold and drop the "show quoted text" chip.
export function expandFoldedQuotes(doc) {
    if (!doc?.querySelectorAll) return doc
    doc.querySelectorAll('details').forEach((details) => {
        details.setAttribute('open', '')
        const folded = details.classList?.contains('guv-quote-fold') || details.classList?.contains('guv-signature-fold')
        if (!folded) return
        Array.from(details.children)
            .filter((child) => child.tagName === 'SUMMARY')
            .forEach((summary) => summary.remove())
    })
    doc.querySelectorAll('[data-collapsed="true"]').forEach((node) => node.setAttribute('data-collapsed', 'false'))
    doc.querySelectorAll('.guv-quote-fold-plain [hidden]').forEach((node) => node.removeAttribute('hidden'))
    return doc
}

function extractHtmlFragment(html) {
    if (!html) return ''
    try {
        const doc = new DOMParser().parseFromString(html, 'text/html')
        expandFoldedQuotes(doc)
        doc.querySelectorAll('script, iframe, object, embed').forEach((node) => node.remove())
        doc.querySelectorAll('*').forEach((node) => {
            Array.from(node.attributes).forEach((attribute) => {
                if (/^on/i.test(attribute.name)) {
                    node.removeAttribute(attribute.name)
                }
            })
        })
        return doc.body?.innerHTML || html
    } catch {
        return html
    }
}

function attachmentNames(content) {
    return (Array.isArray(content?.attachments) ? content.attachments : [])
        .filter((attachment) => attachment && attachment.disposition !== 'inline')
        .map((attachment) => attachment.filename || attachment.name || '')
        .filter(Boolean)
}

// The header block every printed or exported message carries, in order.
export function buildMailHeaderRows(mail, content, formatMailDateLong) {
    const formatDate = typeof formatMailDateLong === 'function' ? formatMailDateLong : (value) => value || ''
    const rows = [
        ['Subject', content?.subject || mail?.subject || '(No Subject)'],
        ['From', getMailSenderLabel(mail, content)],
        ['To', mail?.recipient_to || content?.to || '-'],
        ['CC', content?.cc || '-'],
        ['BCC', content?.bcc || '-'],
        ['Date', formatDate(content?.date || mail?.date) || '-'],
    ]
    const names = attachmentNames(content)
    if (names.length) rows.push(['Attachments', names.join(', ')])
    return rows
}

export function buildMailPlainText(mail, content, formatMailDateLong) {
    const lines = [
        ...buildMailHeaderRows(mail, content, formatMailDateLong).map(([label, value]) => `${label}: ${value}`),
        '',
    ]

    const body = content?.plain_body || htmlToPlainText(content?.html_body) || '(No content)'
    return `${lines.join('\n')}\n${body}`.trim()
}

export function buildMailHtmlDocument(mail, content, formatMailDateLong) {
    const subject = content?.subject || mail?.subject || '(No Subject)'
    const bodyMarkup = content?.html_body
        ? extractHtmlFragment(content.html_body)
        : `<pre>${escapeHtml(content?.plain_body || '(No content)')}</pre>`

    const root = typeof document !== 'undefined' ? document.documentElement : null
    const style = root && typeof window !== 'undefined' && window.getComputedStyle ? window.getComputedStyle(root) : null
    const cssVar = (name, fallback) => (style?.getPropertyValue(name)?.trim() || fallback)
    const scheme = (root?.dataset?.theme || '') === 'dark' ? 'dark' : 'light'
    const headerRows = buildMailHeaderRows(mail, content, formatMailDateLong)
        .filter(([label]) => label !== 'Subject')
        .map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`)
        .join('\n        ')

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(subject)}</title>
  <style>
    :root {
      color-scheme: ${scheme};
      --bg: ${cssVar('--c-bg-alt', '#f4efe4')};
      --card: ${cssVar('--c-surface-2', '#ffffff')};
      --line: ${cssVar('--c-border-1', '#d9d4c7')};
      --text: ${cssVar('--c-text-1', '#1f2328')};
      --muted: ${cssVar('--c-text-2', '#555b63')};
      --accent: ${cssVar('--c-primary', '#fecd01')};
      --shadow: ${cssVar('--shadow-1', 'none')};
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 32px;
      background: var(--bg);
      color: var(--text);
      font-family: Georgia, "Times New Roman", serif;
    }
    .mail-sheet {
      max-width: 920px;
      margin: 0 auto;
      background: var(--card);
      border: 1px solid var(--line);
      border-radius: 18px;
      overflow: hidden;
      box-shadow: var(--shadow);
    }
    .mail-header {
      padding: 28px 32px 22px;
      border-bottom: 1px solid var(--line);
      background: var(--card);
    }
    .mail-subject {
      margin: 0 0 18px;
      font-size: 30px;
      line-height: 1.2;
      letter-spacing: -0.02em;
    }
    .mail-meta {
      display: grid;
      grid-template-columns: minmax(90px, max-content) 1fr;
      gap: 8px 14px;
      font-size: 14px;
      line-height: 1.5;
    }
    .mail-meta dt {
      margin: 0;
      color: var(--muted);
      font-weight: 700;
    }
    .mail-meta dd {
      margin: 0;
      min-width: 0;
      overflow-wrap: anywhere;
    }
    .mail-body {
      padding: 28px 32px 36px;
      font-size: 16px;
      line-height: 1.6;
    }
    .mail-body pre {
      margin: 0;
      white-space: pre-wrap;
      word-break: break-word;
      font-family: "SFMono-Regular", Consolas, monospace;
      font-size: 14px;
      line-height: 1.55;
    }
    img {
      max-width: 100%;
      height: auto;
    }
    details > summary { cursor: pointer; }
    @page { margin: 16mm; }
    @media print {
      /* Paper is always light, whatever the app theme. */
      :root {
        color-scheme: light;
        --bg: #ffffff;
        --card: #ffffff;
        --line: #c9c9c9;
        --text: #111111;
        --muted: #444444;
        --shadow: none;
      }
      html, body {
        background: #ffffff !important;
        color: #111111 !important;
        -webkit-print-color-adjust: exact;
        print-color-adjust: exact;
      }
      body {
        padding: 0;
      }
      .mail-header {
        break-inside: avoid;
        page-break-inside: avoid;
      }
      .mail-body, .mail-body * {
        color: #111111 !important;
        background-color: transparent !important;
      }
      .mail-body a { text-decoration: underline; }
      .mail-body pre { white-space: pre-wrap; }
      details, details[open] { display: block; }
      details > summary { display: none; }
      details::details-content { content-visibility: visible; display: contents; }
      .guv-quote-fold-plain__hidden { display: block !important; }
      blockquote { break-inside: auto; }
      .mail-sheet {
        max-width: none;
        border: 0;
        border-radius: 0;
        box-shadow: none;
      }
      .mail-header,
      .mail-body {
        padding-left: 0;
        padding-right: 0;
      }
    }
  </style>
</head>
<body>
  <article class="mail-sheet">
    <header class="mail-header">
      <h1 class="mail-subject">${escapeHtml(subject)}</h1>
      <dl class="mail-meta">
        ${headerRows}
      </dl>
    </header>
    <section class="mail-body">${bodyMarkup}</section>
  </article>
</body>
</html>`
}

function normalizeCrlf(value) {
    return (value || '').replace(/\r?\n/g, '\r\n')
}

// RFC 5322 date, e.g. "Fri, 11 Dec 2026 09:30:00 +0000". Empty when unparsable.
export function formatRfc5322Date(value) {
    if (value == null || value === '') return ''
    const date = value instanceof Date ? value : new Date(value)
    if (Number.isNaN(date.getTime())) return ''
    return date.toUTCString().replace(/GMT$/, '+0000')
}

function utf8ToBase64(value) {
    const bytes = new TextEncoder().encode(value)
    let binary = ''
    bytes.forEach((byte) => { binary += String.fromCharCode(byte) })
    return btoa(binary)
}

// RFC 2047 encoded-word for header values that are not plain ASCII.
export function encodeHeaderValue(value) {
    const text = String(value ?? '').replace(/[\r\n]+/g, ' ')
    if (/^[\x20-\x7e]*$/.test(text)) return text
    // Keep each encoded word under the 75-character limit without
    // splitting a character across two words.
    const chars = Array.from(text)
    const words = []
    for (let i = 0; i < chars.length; i += 12) {
        words.push(`=?UTF-8?B?${utf8ToBase64(chars.slice(i, i + 12).join(''))}?=`)
    }
    return words.join(' ')
}

function encodeAddressHeader(value) {
    const text = String(value ?? '')
    const match = text.match(/^(.*?)\s*<([^>]+)>$/)
    if (!match || !match[1]) return encodeHeaderValue(text)
    return `${encodeHeaderValue(match[1].replace(/^"|"$/g, ''))} <${match[2]}>`
}

// Used only when the server has no raw copy of the message: rebuilds a
// minimal RFC 822 message from the stored headers and plain-text body.
export function buildFallbackEmlContent(mail, content) {
    const subject = content?.subject || mail?.subject || '(No Subject)'
    const plainBody = content?.plain_body || htmlToPlainText(content?.html_body) || '(No content)'
    const date = formatRfc5322Date(content?.date || mail?.date)
    const headers = [
        `Subject: ${encodeHeaderValue(subject)}`,
        `From: ${encodeAddressHeader(getMailSenderLabel(mail, content))}`,
    ]
    if (mail?.recipient_to) headers.push(`To: ${encodeHeaderValue(mail.recipient_to)}`)
    if (content?.cc) headers.push(`Cc: ${encodeHeaderValue(content.cc)}`)
    if (date) headers.push(`Date: ${date}`)
    headers.push(
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=UTF-8',
        'Content-Transfer-Encoding: 8bit',
    )
    return normalizeCrlf([...headers, '', plainBody].join('\n'))
}

function wrapPdfLine(line, maxLength) {
    const chunks = []
    let remaining = line.trimEnd()

    if (!remaining) return ['']

    while (remaining.length > maxLength) {
        let splitAt = remaining.lastIndexOf(' ', maxLength)
        if (splitAt <= 0) splitAt = maxLength
        chunks.push(remaining.slice(0, splitAt).trimEnd())
        remaining = remaining.slice(splitAt).trimStart()
    }

    chunks.push(remaining)
    return chunks
}

function escapePdfText(value) {
    const normalized = (value || '')
        .normalize('NFKD')
        .replace(/[^\x20-\x7E]/g, '?')
    return normalized
        .replace(/\\/g, '\\\\')
        .replace(/\(/g, '\\(')
        .replace(/\)/g, '\\)')
}

export function buildSimplePdfBytes(text) {
    const encoder = new TextEncoder()
    const wrappedLines = normalizeCrlf(text)
        .split('\r\n')
        .flatMap((line) => wrapPdfLine(line, 92))

    const pageHeight = 842
    const topY = 792
    const lineHeight = 16
    const bottomMargin = 48
    const linesPerPage = Math.max(1, Math.floor((topY - bottomMargin) / lineHeight))
    const pages = []

    for (let index = 0; index < wrappedLines.length; index += linesPerPage) {
        pages.push(wrappedLines.slice(index, index + linesPerPage))
    }
    if (pages.length === 0) pages.push([''])

    const fontObjectId = 3 + (pages.length * 2)
    const objects = [
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
        `2 0 obj << /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, pageIndex) => `${3 + (pageIndex * 2)} 0 R`).join(' ')}] >> endobj`,
    ]

    pages.forEach((pageLines, pageIndex) => {
        const pageObjectId = 3 + (pageIndex * 2)
        const contentObjectId = pageObjectId + 1
        const streamLines = ['BT', '/F1 11 Tf', `48 ${topY} Td`]

        pageLines.forEach((line, lineIndex) => {
            if (lineIndex > 0) streamLines.push(`0 -${lineHeight} Td`)
            streamLines.push(`(${escapePdfText(line)}) Tj`)
        })
        streamLines.push('ET')

        const stream = `${streamLines.join('\n')}\n`
        const streamBytes = encoder.encode(stream)

        objects.push(
            `${pageObjectId} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 ${pageHeight}] /Resources << /Font << /F1 ${fontObjectId} 0 R >> >> /Contents ${contentObjectId} 0 R >> endobj`,
        )
        objects.push(
            `${contentObjectId} 0 obj << /Length ${streamBytes.length} >> stream\n${stream}endstream\nendobj`,
        )
    })

    objects.push(`${fontObjectId} 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj`)

    let pdf = '%PDF-1.4\n'
    const offsets = [0]

    objects.forEach((object) => {
        offsets.push(pdf.length)
        pdf += `${object}\n`
    })

    const xrefOffset = pdf.length
    pdf += `xref\n0 ${objects.length + 1}\n`
    pdf += '0000000000 65535 f \n'
    offsets.slice(1).forEach((offset) => {
        pdf += `${offset.toString().padStart(10, '0')} 00000 n \n`
    })
    pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`

    return encoder.encode(pdf)
}

export async function saveBlobWithPicker(blob, options) {
    if (isNativeDownloadAvailable()) return saveNativeDownload(blob, options.suggestedName)
    const suggestedName = sanitizeDownloadFilename(options.suggestedName)

    if (typeof window.showSaveFilePicker === 'function') {
        try {
            const handle = await window.showSaveFilePicker({ suggestedName, types: options.types })
            const writable = await handle.createWritable()
            await writable.write(blob)
            await writable.close()
            return 'saved'
        } catch (error) {
            if (error?.name === 'AbortError') return 'cancelled'
        }
    }

    return downloadBlob(blob, suggestedName)
}

export function printMailHtml(html) {
    return new Promise((resolve, reject) => {
        const frame = document.createElement('iframe')
        frame.setAttribute('sandbox', 'allow-same-origin allow-modals')
        frame.style.position = 'fixed'
        frame.style.right = '0'
        frame.style.bottom = '0'
        frame.style.width = '0'
        frame.style.height = '0'
        frame.style.border = '0'

        const cleanup = () => {
            window.setTimeout(() => frame.remove(), 1000)
        }

        frame.onload = () => {
            const targetWindow = frame.contentWindow
            if (!targetWindow) {
                cleanup()
                reject(new Error('Print view could not be created.'))
                return
            }

            let settled = false
            const settle = () => {
                if (settled) return
                settled = true
                cleanup()
                resolve()
            }

            const handleAfterPrint = () => {
                targetWindow.removeEventListener('afterprint', handleAfterPrint)
                settle()
            }

            targetWindow.addEventListener('afterprint', handleAfterPrint)
            window.setTimeout(() => {
                try {
                    targetWindow.focus()
                    targetWindow.print()
                    window.setTimeout(settle, 1500)
                } catch (error) {
                    targetWindow.removeEventListener('afterprint', handleAfterPrint)
                    cleanup()
                    reject(error)
                }
            }, 120)
        }

        document.body.appendChild(frame)
        frame.srcdoc = sanitizeMailHtml(html, { forPrint: true })
    })
}

export async function buildVisualPdfBytesFromHtml(html, { accountId } = {}) {
    const pageWidthPt = 595.28
    const pageHeightPt = 841.89
    const marginPt = 20
    const printableWidthPt = pageWidthPt - marginPt * 2
    const printableHeightPt = pageHeightPt - marginPt * 2

    const frame = document.createElement('iframe')
    frame.style.position = 'fixed'
    frame.style.left = '-10000px'
    frame.style.top = '0'
    frame.style.width = '1024px'
    frame.style.height = '1000px'
    frame.style.border = '0'
    frame.style.background = 'white'
    frame.setAttribute('aria-hidden', 'true')
    frame.setAttribute('sandbox', 'allow-same-origin')

    const cleanup = () => {
        window.setTimeout(() => frame.remove(), 200)
    }

    const awaitLoad = () => new Promise((resolve, reject) => {
        const timer = window.setTimeout(() => reject(new Error('HTML render timed out.')), 20000)
        frame.onload = () => {
            window.clearTimeout(timer)
            resolve()
        }
    })

    document.body.appendChild(frame)
    frame.srcdoc = sanitizeMailHtml(html, { accountId, forPrint: true })
    await awaitLoad()

    const doc = frame.contentDocument
    if (!doc) {
        cleanup()
        throw new Error('HTML render failed.')
    }

    const images = Array.from(doc.images || [])
    const awaitImages = async () => {
        const start = Date.now()
        await Promise.all(images.map((img) => new Promise((resolve) => {
            if (!img) return resolve()
            if (img.complete || !img.hasAttribute('src')) return resolve()
            const done = () => {
                img.removeEventListener('load', done)
                img.removeEventListener('error', done)
                resolve()
            }
            img.addEventListener('load', done)
            img.addEventListener('error', done)
        })))
        // extra small wait for layout
        const elapsed = Date.now() - start
        if (elapsed < 150) {
            await new Promise((r) => window.setTimeout(r, 150 - elapsed))
        }
    }

    await awaitImages()

    try {
        const [{ default: html2canvas }, { PDFDocument }] = await Promise.all([
            import('html2canvas'),
            import('pdf-lib'),
        ])

        const body = doc.body
        const rect = body.getBoundingClientRect()
        const width = Math.max(1, Math.ceil(rect.width || doc.documentElement.scrollWidth || 1024))
        const height = Math.max(1, Math.ceil(doc.documentElement.scrollHeight || body.scrollHeight || 1000))
        frame.style.width = `${width}px`
        frame.style.height = `${Math.min(height, 1200)}px`

        const canvas = await html2canvas(body, {
            backgroundColor: '#ffffff',
            scale: 2,
            useCORS: true,
            allowTaint: false,
            windowWidth: width,
            windowHeight: height,
            scrollX: 0,
            scrollY: 0,
        })

        const ptPerPx = printableWidthPt / canvas.width
        const sliceHeightPx = Math.max(1, Math.floor(printableHeightPt / ptPerPx))

        const pdf = await PDFDocument.create()

        const toJpegBytes = (canvasEl) => {
            const dataUrl = canvasEl.toDataURL('image/jpeg', 0.92)
            const base64 = dataUrl.split(',')[1] || ''
            const binary = atob(base64)
            const bytes = new Uint8Array(binary.length)
            for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
            return bytes
        }

        for (let y = 0; y < canvas.height; y += sliceHeightPx) {
            const slice = document.createElement('canvas')
            slice.width = canvas.width
            slice.height = Math.min(sliceHeightPx, canvas.height - y)
            const ctx = slice.getContext('2d')
            ctx.drawImage(canvas, 0, y, canvas.width, slice.height, 0, 0, canvas.width, slice.height)

            const jpegBytes = toJpegBytes(slice)
            const jpg = await pdf.embedJpg(jpegBytes)
            const page = pdf.addPage([pageWidthPt, pageHeightPt])
            const drawHeightPt = slice.height * ptPerPx
            page.drawImage(jpg, {
                x: marginPt,
                y: pageHeightPt - marginPt - drawHeightPt,
                width: printableWidthPt,
                height: drawHeightPt,
            })
        }

        const out = await pdf.save()
        cleanup()
        return out
    } catch (error) {
        cleanup()
        throw error
    }
}
