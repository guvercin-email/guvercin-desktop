import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { createInstance } from 'i18next'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import {
  UPDATE_STATUS,
  checkForAppUpdate,
  createProgressTracker,
  discardUpdate,
  downloadAndInstallUpdate,
  formatBytes,
  getCurrentVersion,
  isUpdaterSupported,
} from '../utils/updaterApi.js'

register('../../scripts/jsx-loader.mjs', import.meta.url)
const { default: UpdateCard } = await import('./UpdateCard.jsx')
const i18n = createInstance()
await i18n.init({ lng: 'en', resources: { en: { translation: {} } }, keySeparator: false, nsSeparator: false })

/* ─── updaterApi ─────────────────────────────────────────────────── */

const desktop = (overrides = {}) => ({ isDesktop: () => true, ...overrides })
const browser = { isDesktop: () => false, loadUpdater: () => { throw new Error('must not load the plugin') } }

test('updaterApi degrades to harmless results outside the desktop app', async () => {
  assert.equal(isUpdaterSupported(browser), false)
  assert.equal(isUpdaterSupported(desktop()), true)
  assert.deepEqual(await checkForAppUpdate(browser), { status: UPDATE_STATUS.UNSUPPORTED })
  assert.equal(await getCurrentVersion(browser), '')
  await assert.rejects(downloadAndInstallUpdate({ update: {} }, {}, browser), /desktop app/)
})

test('updaterApi detects the Tauri runtime by default', () => {
  // Node has no window, so the default probe must say "not desktop".
  assert.equal(isUpdaterSupported(), false)
})

test('checkForAppUpdate reports up-to-date when the plugin finds nothing', async () => {
  const deps = desktop({ loadUpdater: async () => ({ check: async () => null }) })
  assert.deepEqual(await checkForAppUpdate(deps), { status: UPDATE_STATUS.UP_TO_DATE })
})

test('checkForAppUpdate describes an available update', async () => {
  const update = { version: '0.7.0', currentVersion: '0.6.0', body: 'Fixes', date: '2026-12-20 10:00:00.0 +00:00:00' }
  const deps = desktop({ loadUpdater: async () => ({ check: async () => update }) })
  assert.deepEqual(await checkForAppUpdate(deps), {
    status: UPDATE_STATUS.AVAILABLE,
    version: '0.7.0',
    currentVersion: '0.6.0',
    notes: 'Fixes',
    date: '2026-12-20 10:00:00.0 +00:00:00',
    update,
  })
  const bare = await checkForAppUpdate(desktop({ loadUpdater: async () => ({ check: async () => ({ version: '1.0.0' }) }) }))
  assert.equal(bare.notes, '')
  assert.equal(bare.currentVersion, '')
})

test('checkForAppUpdate passes plugin errors through', async () => {
  const deps = desktop({ loadUpdater: async () => ({ check: async () => { throw new Error('404 latest.json') } }) })
  await assert.rejects(checkForAppUpdate(deps), /404 latest\.json/)
})

test('getCurrentVersion reads the app version and swallows failures', async () => {
  assert.equal(await getCurrentVersion(desktop({ loadApp: async () => ({ getVersion: async () => '0.6.0' }) })), '0.6.0')
  assert.equal(await getCurrentVersion(desktop({ loadApp: async () => { throw new Error('nope') } })), '')
})

test('createProgressTracker turns download events into percentages', () => {
  const seen = []
  const track = createProgressTracker((p) => seen.push(p))
  track({ event: 'Started', data: { contentLength: 1000 } })
  track({ event: 'Progress', data: { chunkLength: 250 } })
  track({ event: 'Progress', data: { chunkLength: 500 } })
  track({ event: 'Progress', data: { chunkLength: 400 } }) // overshoot is clamped
  track({ event: 'Finished' })
  track({ event: 'Mystery' })
  assert.deepEqual(seen.map((p) => p.percent), [0, 25, 75, 100, 100])
  assert.equal(seen[3].downloaded, 1150)
  assert.equal(seen.at(-1).finished, true)
})

test('createProgressTracker reports bytes when the length is unknown', () => {
  const seen = []
  const track = createProgressTracker((p) => seen.push(p))
  track({ event: 'Started', data: {} })
  track({ event: 'Progress', data: { chunkLength: 2048 } })
  track({ event: 'Progress', data: { chunkLength: -5 } })
  assert.deepEqual(seen.map((p) => [p.downloaded, p.total, p.percent]), [[0, null, null], [2048, null, null], [2048, null, null]])
  // A missing callback is fine.
  createProgressTracker()({ event: 'Finished' })
})

test('downloadAndInstallUpdate installs, reports progress and relaunches', async () => {
  const calls = []
  const update = {
    downloadAndInstall: async (onEvent) => {
      calls.push('install')
      onEvent({ event: 'Started', data: { contentLength: 10 } })
      onEvent({ event: 'Progress', data: { chunkLength: 10 } })
      onEvent({ event: 'Finished' })
    },
  }
  const progress = []
  const deps = desktop({ loadProcess: async () => ({ relaunch: async () => calls.push('relaunch') }) })
  await downloadAndInstallUpdate({ update }, { onProgress: (p) => progress.push(p.percent) }, deps)
  assert.deepEqual(calls, ['install', 'relaunch'])
  assert.deepEqual(progress, [0, 100, 100])

  calls.length = 0
  await downloadAndInstallUpdate({ update }, { restart: false }, deps)
  assert.deepEqual(calls, ['install'])
})

test('downloadAndInstallUpdate does not relaunch when the install fails', async () => {
  let relaunched = false
  const deps = desktop({ loadProcess: async () => ({ relaunch: async () => { relaunched = true } }) })
  const update = { downloadAndInstall: async () => { throw new Error('signature mismatch') } }
  await assert.rejects(downloadAndInstallUpdate({ update }, {}, deps), /signature mismatch/)
  assert.equal(relaunched, false)
  await assert.rejects(downloadAndInstallUpdate(null, {}, deps), /No update to install/)
  await assert.rejects(downloadAndInstallUpdate({ update: {} }, {}, deps), /No update to install/)
})

test('discardUpdate closes the native handle and tolerates failures', async () => {
  let closed = 0
  await discardUpdate({ update: { close: async () => { closed += 1 } } })
  await discardUpdate({ update: { close: async () => { throw new Error('gone') } } })
  await discardUpdate(null)
  await discardUpdate({ update: {} })
  assert.equal(closed, 1)
})

test('formatBytes keeps sizes short', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(1536), '1.5 KB')
  assert.equal(formatBytes(25 * 1024 * 1024), '25 MB')
  assert.equal(formatBytes(3 * 1024 ** 3), '3.0 GB')
  assert.equal(formatBytes(-1), '')
  assert.equal(formatBytes('x'), '')
})

/* ─── UpdateCard ─────────────────────────────────────────────────── */

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function fakeApi(overrides = {}) {
  const calls = []
  const api = {
    isSupported: () => true,
    getCurrentVersion: async () => '0.6.0',
    check: async () => ({ status: UPDATE_STATUS.UP_TO_DATE }),
    install: async () => {},
    discard: async (found) => { calls.push(['discard', found?.version]) },
    getAutoCheck: () => true,
    setAutoCheck: (enabled) => { calls.push(['autoCheck', enabled]); return enabled },
    openReleasePage: async () => { calls.push(['releasePage']) },
    ...overrides,
  }
  return { api, calls }
}

async function mount(t, api) {
  const { window } = new JSDOM('<div id="root"></div>')
  const oldGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(window.document.querySelector('#root'))
  let unmounted = false
  const unmount = () => {
    if (unmounted) return
    unmounted = true
    act(() => root.unmount())
  }
  t.after(() => {
    unmount()
    window.close()
    Object.assign(globalThis, oldGlobals)
  })
  await act(async () => {
    root.render(createElement(I18nextProvider, { i18n }, createElement(UpdateCard, { api })))
    await Promise.resolve()
  })
  return { root: window.document.querySelector('#root'), unmount }
}

const button = (root, label) => [...root.querySelectorAll('button')].find((b) => b.textContent === label)

async function click(element) {
  await act(async () => {
    element.click()
    await Promise.resolve()
  })
}

test('UpdateCard shows the current version and reports an up-to-date app', async (t) => {
  const pending = deferred()
  const { api } = fakeApi({ check: () => pending.promise })
  const { root } = await mount(t, api)
  assert.match(root.textContent, /Current version0\.6\.0/)

  await click(button(root, 'Check for updates'))
  assert.match(root.textContent, /Checking for updates…/)
  assert.equal(button(root, 'Check for updates').disabled, true)

  await act(async () => { pending.resolve({ status: UPDATE_STATUS.UP_TO_DATE }) })
  assert.match(root.textContent, /guvercin is up to date\./)
  assert.equal(button(root, 'Check for updates').disabled, false)
})

test('UpdateCard offers an available update with its notes and installs it with progress', async (t) => {
  const found = { status: UPDATE_STATUS.AVAILABLE, version: '0.7.0', currentVersion: '0.6.1', notes: 'New: updater\n<b>not html</b>', update: {} }
  let report
  const installing = deferred()
  const { api, calls } = fakeApi({
    check: async () => found,
    install: (target, { onProgress }) => {
      calls.push(['install', target.version])
      report = onProgress
      return installing.promise
    },
  })
  const { root } = await mount(t, api)
  await click(button(root, 'Check for updates'))

  assert.match(root.textContent, /guvercin 0\.7\.0 is available\./)
  assert.match(root.textContent, /Release notes/)
  // Notes are text, never markup.
  assert.equal(root.querySelector('.update-card__notes-body').textContent, 'New: updater\n<b>not html</b>')
  assert.equal(root.querySelector('.update-card__notes-body b'), null)
  // The version the plugin reports replaces the one read at mount.
  assert.match(root.textContent, /Current version0\.6\.1/)

  await click(button(root, 'Install and restart'))
  assert.deepEqual(calls.at(-1), ['install', '0.7.0'])
  assert.equal(button(root, 'Installing…').disabled, true)
  assert.match(root.textContent, /Downloading update… 0 B/)

  await act(async () => { report({ downloaded: 512, total: 1024, percent: 50, finished: false }) })
  assert.match(root.textContent, /Downloading update… 50%/)
  assert.equal(root.querySelector('progress').getAttribute('value'), '50')

  await act(async () => { report({ downloaded: 1024, total: 1024, percent: 100, finished: true }) })
  assert.match(root.textContent, /Restarting…/)
  await act(async () => { installing.resolve() })
  assert.match(root.textContent, /Restarting…/)
})

test('UpdateCard points to the release page when the install fails', async (t) => {
  const found = { status: UPDATE_STATUS.AVAILABLE, version: '0.7.0', notes: '', update: {} }
  const { api, calls } = fakeApi({
    check: async () => found,
    install: async () => { throw new Error('deb cannot self-update') },
  })
  const originalError = console.error
  console.error = () => {}
  t.after(() => { console.error = originalError })
  const { root } = await mount(t, api)
  await click(button(root, 'Check for updates'))
  assert.equal(root.querySelector('.update-card__notes'), null)
  await click(button(root, 'Install and restart'))

  assert.match(root.textContent, /guvercin 0\.7\.0 could not be installed from here\. Download it from the release page\./)
  assert.ok(root.querySelector('[role="alert"]'))
  await click(button(root, 'Open release page'))
  assert.deepEqual(calls.at(-1), ['releasePage'])
  // Checking again is still possible.
  assert.equal(button(root, 'Check for updates').disabled, false)
})

test('UpdateCard reports a failed check and lets the user retry', async (t) => {
  let attempts = 0
  const { api } = fakeApi({
    check: async () => {
      attempts += 1
      if (attempts === 1) throw new Error('offline')
      return { status: UPDATE_STATUS.UP_TO_DATE }
    },
  })
  const originalWarn = console.warn
  console.warn = () => {}
  t.after(() => { console.warn = originalWarn })
  const { root } = await mount(t, api)
  await click(button(root, 'Check for updates'))
  assert.match(root.textContent, /Could not check for updates\. Check your connection and try again\./)
  await click(button(root, 'Check for updates'))
  assert.match(root.textContent, /guvercin is up to date\./)
  assert.doesNotMatch(root.textContent, /Could not check/)
})

test('UpdateCard saves the automatic-check switch immediately', async (t) => {
  const { api, calls } = fakeApi({ getAutoCheck: () => false })
  const { root } = await mount(t, api)
  const toggle = root.querySelector('[role="switch"]')
  assert.equal(toggle.getAttribute('aria-checked'), 'false')
  assert.match(root.textContent, /Check for updates automatically/)
  await click(toggle)
  assert.deepEqual(calls.at(-1), ['autoCheck', true])
  assert.equal(toggle.getAttribute('aria-checked'), 'true')
  await click(toggle)
  assert.deepEqual(calls.at(-1), ['autoCheck', false])
  assert.equal(toggle.getAttribute('aria-checked'), 'false')
})

test('UpdateCard releases an update it found but did not install', async (t) => {
  const { api, calls } = fakeApi({ check: async () => ({ status: UPDATE_STATUS.AVAILABLE, version: '0.7.0', update: {} }) })
  const { root, unmount } = await mount(t, api)
  await click(button(root, 'Check for updates'))
  assert.ok(button(root, 'Install and restart'))
  unmount()
  assert.deepEqual(calls.filter(([name]) => name === 'discard'), [['discard', '0.7.0']])
})

test('UpdateCard explains that updates need the desktop app in the browser demo', async (t) => {
  let versionAsked = false
  const { api } = fakeApi({ isSupported: () => false, getCurrentVersion: async () => { versionAsked = true; return 'x' } })
  const { root } = await mount(t, api)
  assert.match(root.textContent, /Updates are installed by the desktop app\./)
  assert.equal(button(root, 'Check for updates'), undefined)
  assert.equal(root.querySelector('[role="switch"]'), null)
  assert.match(root.textContent, /Current version—/)
  assert.equal(versionAsked, false)
})

test('UpdateCard switch is named and described by its own text, with ids unique per card', async (t) => {
  const { api } = fakeApi()
  const { root } = await mount(t, api)
  const toggle = root.querySelector('[role="switch"]')
  const text = (attribute) => root.ownerDocument.getElementById(toggle.getAttribute(attribute))?.textContent
  assert.equal(text('aria-labelledby'), 'Check for updates automatically')
  assert.match(text('aria-describedby'), /once a day/)
  assert.notEqual(toggle.getAttribute('aria-labelledby'), 'update-card-auto-label')
})
