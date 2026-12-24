import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

// Turkish strings that were visibly wrong on screen (wave 1 copy audit). Kept
// here so a catalogue re-export or machine pass does not quietly bring them back.
const tr = JSON.parse(await readFile(new URL('../locales/tr/translation.json', import.meta.url), 'utf8'))

test('Turkish copy fixes stay fixed', () => {
  const expected = {
    'Home': 'Ev',
    'Mail': 'E-posta',
    'New Mail': 'Yeni e-posta',
    'Leave message': 'Kaydedilmemiş değişiklikler',
    'Move to Spam': 'Spam’e taşı',
    'Discard message': 'Gönderimi iptal et',
    'Discard draft': 'Taslağı at',
    'idle': 'Güncel',
    'Reachable': 'Bağlı',
    'Backend': 'Yerel servis',
    'Queue': 'Bekleyen işlemler',
    'Offline Setup': 'Çevrimdışı erişim',
    'Save Settings and Test': 'Bağlan',
    'Sign in with Microsoft': 'Microsoft ile devam et',
    'Continue with Google': 'Google ile devam et',
    'Search results found': '{{count}} sonuç bulundu',
    'Tentative': 'Kesin değil',
    'Due date': 'Son tarih',
    'Days waiting': 'Bekleme süresi',
  }
  for (const [key, value] of Object.entries(expected)) assert.equal(tr[key], value, key)
  assert.match(tr['Your message mentions an attachment, but no file is attached. Send anyway?'], /^E-postanızda /)
})

test('Turkish catalogue has no known typos, stale tech names or "ileti"', () => {
  const offenders = Object.entries(tr).filter(([, value]) =>
    /E-postaden|E-postaniz|Spame\b|Flask|(^|[^\p{L}])[iİ]leti(?!l)/u.test(value))
  assert.deepEqual(offenders, [])
})
