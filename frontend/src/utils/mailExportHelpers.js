export function sanitizeFileName(value) {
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

export function escapeHtml(value) {
    return (value || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
}

export function getMailSenderLabel(mail, content) {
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
    } catch (error) {
        console.debug('[mailExportHelpers] htmlToPlainText failed, returning raw HTML:', error)
        return html
    }
}

export function extractHtmlFragment(html) {
    if (!html) return ''
    try {
        const doc = new DOMParser().parseFromString(html, 'text/html')
        doc.querySelectorAll('script, iframe, object, embed').forEach((node) => node.remove())
        doc.querySelectorAll('*').forEach((node) => {
            Array.from(node.attributes).forEach((attribute) => {
                if (/^on/i.test(attribute.name)) {
                    node.removeAttribute(attribute.name)
                }
            })
        })
        return doc.body?.innerHTML || html
    } catch (error) {
        console.debug('[mailExportHelpers] extractHtmlFragment failed, returning raw HTML:', error)
        return html
    }
}

export function buildMailPlainText(mail, content, formatMailDateLong) {
    const lines = [
        `Subject: ${content?.subject || mail?.subject || '(No Subject)'}`,
        `From: ${getMailSenderLabel(mail, content)}`,
        `To: ${mail?.recipient_to || '-'}`,
        `CC: ${content?.cc || '-'}`,
        `BCC: ${content?.bcc || '-'}`,
        `Date: ${formatMailDateLong(content?.date || mail?.date) || '-'}`,
        '',
    ]

    const body = content?.plain_body || htmlToPlainText(content?.html_body) || '(No content)'
    return `${lines.join('\n')}${body}`.trim()
}

export function buildMailHtmlDocument(mail, content, formatMailDateLong) {
    const subject = content?.subject || mail?.subject || '(No Subject)'
    const bodyMarkup = content?.html_body
        ? extractHtmlFragment(content.html_body)
        : `<pre>${escapeHtml(content?.plain_body || '(No content)')}</pre>`

    const style = typeof window !== 'undefined' ? window.getComputedStyle(document.documentElement) : null
    const cssVar = (name) => (style?.getPropertyValue(name)?.trim() || '')
    const scheme = (document?.documentElement?.dataset?.theme || '') === 'dark' ? 'dark' : 'light'

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(subject)}</title>
  <style>
    :root {
      color-scheme: ${scheme};
      --bg: ${cssVar('--c-bg-alt')};
      --card: ${cssVar('--c-surface-2')};
      --line: ${cssVar('--c-border-1')};
      --text: ${cssVar('--c-text-1')};
      --muted: ${cssVar('--c-text-2')};
      --accent: ${cssVar('--c-primary')};
      --shadow: ${cssVar('--shadow-1')};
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
      grid-template-columns: 90px 1fr;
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
    @media print {
      body {
        padding: 0;
        background: var(--card);
      }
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
        <dt>From</dt><dd>${escapeHtml(getMailSenderLabel(mail, content))}</dd>
        <dt>To</dt><dd>${escapeHtml(mail?.recipient_to || '-')}</dd>
        <dt>CC</dt><dd>${escapeHtml(content?.cc || '-')}</dd>
        <dt>BCC</dt><dd>${escapeHtml(content?.bcc || '-')}</dd>
        <dt>Date</dt><dd>${escapeHtml(formatMailDateLong(content?.date || mail?.date) || '-')}</dd>
      </dl>
    </header>
    <section class="mail-body">${bodyMarkup}</section>
  </article>
</body>
</html>`
}

export function normalizeCrlf(value) {
    return (value || '').replace(/\r?\n/g, '\r\n')
}

export function buildFallbackMsgContent(mail, content, formatMailDateLong) {
    const subject = content?.subject || mail?.subject || '(No Subject)'
    const plainBody = content?.plain_body || htmlToPlainText(content?.html_body) || '(No content)'

    return normalizeCrlf([
        `Subject: ${subject}`,
        `From: ${getMailSenderLabel(mail, content)}`,
        `To: ${mail?.recipient_to || ''}`,
        `CC: ${content?.cc || ''}`,
        `BCC: ${content?.bcc || ''}`,
        `Date: ${formatMailDateLong(content?.date || mail?.date) || ''}`,
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=UTF-8',
        'Content-Transfer-Encoding: 8bit',
        '',
        plainBody,
    ].join('\n'))
}

export function buildFallbackEmlContent(mail, content, formatMailDateLong) {
    const subject = content?.subject || mail?.subject || '(No Subject)'
    const plainBody = content?.plain_body || htmlToPlainText(content?.html_body) || '(No content)'

    return normalizeCrlf([
        `Subject: ${subject}`,
        `From: ${getMailSenderLabel(mail, content)}`,
        `To: ${mail?.recipient_to || ''}`,
        `CC: ${content?.cc || ''}`,
        `BCC: ${content?.bcc || ''}`,
        `Date: ${formatMailDateLong(content?.date || mail?.date) || ''}`,
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=UTF-8',
        'Content-Transfer-Encoding: 8bit',
        '',
        plainBody,
    ].join('\n'))
}

export function wrapPdfLine(line, maxLength) {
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

export function escapePdfText(value) {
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
