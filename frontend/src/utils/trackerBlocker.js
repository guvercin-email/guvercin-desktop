// Dedicated open-tracking hosts also recognized by the image proxy. Mixed-use
// providers are matched with a resource path below.
const TRACKER_HOSTS = [
  'bl-1.com', 'ct.sendgrid.net', 'getnotify.com', 'google-analytics.com',
  'mailfoogae.appspot.com', 'mailstat.us', 'mltrk.io', 'pstmrk.it',
  'r.superhuman.com', 't.sidekickopen01.com', 't.yesware.com', 'track.customer.io',
  'track.hubspot.com', 'tracking.cirrusinsight.com',
]

const ASCII_SPACE = /[\t\n\f\r ]/
const SRCSET_SEPARATOR = /[\t\n\f\r ,]/
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

function srcsetUrls(value) {
  const urls = []
  let index = 0
  while (index < value.length) {
    while (SRCSET_SEPARATOR.test(value[index] ?? '')) index += 1
    if (index === value.length) break
    const start = index
    while (index < value.length && !ASCII_SPACE.test(value[index])) index += 1
    const url = value.slice(start, index)
    urls.push(url.replace(/,+$/, ''))
    if (url.endsWith(',')) continue

    // Commas in URLs and descriptor parentheses are part of the candidate.
    let parentheses = 0
    while (index < value.length) {
      const char = value[index++]
      if (char === ',' && parentheses === 0) break
      if (char === '(') parentheses += 1
      if (char === ')') parentheses = Math.max(0, parentheses - 1)
    }
  }
  return urls
}

function webUrl(value) {
  if (!/^(?:https?:)?\/\//i.test(value)) return null
  try {
    const url = new URL(value, 'https://example.invalid')
    if (url.username || url.password) return null
    url.hash = ''
    url.hostname = url.hostname.replace(/\.$/, '')
    return LOOPBACK_HOSTS.has(url.hostname) ? null : url
  } catch {
    return null
  }
}

function domainMatches(host, domain) {
  return host === domain || host.endsWith('.' + domain)
}

function knownTracker(url) {
  const { hostname, pathname } = url
  return TRACKER_HOSTS.some((host) => domainMatches(hostname, host))
    || (domainMatches(hostname, 'list-manage.com') && pathname === '/track/open.php')
    || (domainMatches(hostname, 'mailtrack.io') && /^\/trace(?:\/|$)/.test(pathname))
    || (domainMatches(hostname, 'mandrillapp.com') && /^\/track\/open\.php$/.test(pathname))
}

function pixelValue(value, allowUnitless) {
  const match = /^(?:\d+(?:\.\d*)?|\.\d+)(?:px)?$/i.exec(value)
  if (!match || (!allowUnitless && !/px$/i.test(value) && Number(value) !== 0)) return null
  const size = Number.parseFloat(value)
  return Number.isFinite(size) ? size : null
}

function tinyDimension(element, dimension) {
  const style = element.style
  const minimum = style.getPropertyValue('min-' + dimension).trim()
  if (minimum) {
    const size = pixelValue(minimum, false)
    if (size === null || size > 1) return false
  }

  const inline = style.getPropertyValue(dimension).trim()
  const attribute = element.getAttribute(dimension)?.trim() ?? ''
  const size = inline ? pixelValue(inline, false) : pixelValue(attribute, true)
  return size !== null && size <= 1
}

function trackerPixel(element, url) {
  if (tinyDimension(element, 'width') && tinyDimension(element, 'height')) return true

  // Branded SendGrid hosts can use this path. Require independent layout
  // evidence to distinguish them from an unrelated image with the same path.
  return url.pathname === '/wf/open' && (
    element.hidden || element.style.display === 'none' || element.style.visibility === 'hidden'
  )
}

function sourceValues(element) {
  return [
    element.getAttribute('src')?.trim(),
    ...srcsetUrls(element.getAttribute('srcset') ?? ''),
  ].filter(Boolean)
}

/**
 * Inspect an inert mail tree before any image can be used. Return one fallback
 * source per image and remove the live source attributes. The caller can then
 * offer eligible sources through its existing image-loading controls.
 */
export function blockMailTrackers(doc) {
  const blocked = new Set()
  const inputs = [...doc.querySelectorAll('img, input[type="image" i], picture > source')]
  const sources = inputs.map((element) => {
    const values = sourceValues(element)
    const layout = element.localName === 'source' ? element.parentElement.querySelector('img') : element
    const urls = values.map(webUrl)
    for (const url of urls) {
      if (url && (knownTracker(url) || (layout && trackerPixel(layout, url)))) blocked.add(url.href)
    }
    return { element, values, urls }
  })

  const images = []
  for (const { element, values, urls } of sources) {
    element.removeAttribute('src')
    element.removeAttribute('srcset')
    if (element.localName !== 'img') continue

    const index = values.findIndex((_, index) => !blocked.has(urls[index]?.href))
    if (index !== -1) images.push({ element, src: values[index] })
    else if (values.length) element.remove()
  }

  return { blockedTrackerCount: blocked.size, images }
}
