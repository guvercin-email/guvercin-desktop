import test from 'node:test'
import assert from 'node:assert/strict'
import { detectDuplicateGroups, mergeContactsLosslessly } from './contactDedupe.js'

const item = (value, label = 'work') => ({ label, value })
const record = (id, card) => ({ id, card, updated_at: '2026-02-01' })

test('finds non-primary email and phone matches, retaining original records in input order', () => {
  const a = record(1, { emails: [item('one@example.org'), item(' A+B@example.org ')] })
  const b = record(2, { phones: [item('42'), item('+90 (212) 123-45-67')] })
  const c = record(3, { emails: [item('a+b@EXAMPLE.ORG', 'home')] })
  const d = record(4, { phones: [item('90 2121234567')] })
  const groups = detectDuplicateGroups([a, b, c, d, { emails: ['a@example.org'] }])
  assert.deepEqual(groups, [
    { contacts: [a, c], reasons: ['email'] },
    { contacts: [b, d], reasons: ['phone'] },
  ])
  assert.equal(groups[0].contacts[0], a)
})

test('folds Turkish letters, combining marks, case and whitespace across structured and display names', () => {
  const a = { name: { first: 'Işıl', middle: 'Özgür', last: 'ÇELİK' } }
  const b = { displayName: '  isil   Ozgur\tCelik ' }
  const c = { name: 'IŞIL ÖZGÜR ÇELİK'.normalize('NFD') }
  assert.deepEqual(detectDuplicateGroups([a, b, c, { displayName: 'Işıl Çelik' }]), [
    { contacts: [a, b, c], reasons: ['name'] },
  ])
})

test('a bridge unites earlier groups and reports every distinct reason once', () => {
  const contacts = [
    { emails: ['ada@example.org'] },
    { phones: ['+1 555'] },
    { emails: ['ada@example.org'], displayName: 'Ada Işık' },
    { phones: ['1555'], displayName: 'Ada Isik' },
    { phones: ['1-555'], emails: ['ADA@example.org', 'ada@example.org'] },
  ]
  assert.deepEqual(detectDuplicateGroups(contacts), [
    { contacts, reasons: ['email', 'phone', 'name'] },
  ])
})

test('ignores missing identifiers, empty fields, self matches, company and nickname', () => {
  const blank = { emails: [null, item(' ')], phones: [item('+-()')], name: { nickname: 'Ali' },
    displayName: '\t', organization: { company: 'Office' } }
  assert.deepEqual(detectDuplicateGroups(), [])
  assert.deepEqual(detectDuplicateGroups([null, {}, blank, { ...blank },
    { emails: ['a@b.co', 'A@b.co'], phones: ['123', '1 23'] },
    { phones: ['0123'] }, { emails: ['123'] },
  ]), [])
})

test('keeps the primary identity, formatting, metadata and order while combining card collections', () => {
  const home = { label: 'home', street: '12 South Rd', city: 'York', postalCode: '123' }
  const primary = record(7, {
    uid: 'primary', addressBook: 'local', name: { first: 'Ada', last: 'Kay' },
    emails: [item('Me@example.org')], phones: [item('+1 234', 'mobile')],
    addresses: [home], websites: [item('https://example.org/A')], im: [item('@ada')],
    categories: ['Family'], organization: { company: 'A' }, personal: { birthday: '1990-01-01' },
    photo: '', isFavorite: false,
  })
  const duplicate = record(8, {
    uid: 'other', addressBook: 'remote', displayName: 'Other name',
    emails: [item(' me@example.ORG ', 'home'), item('other@example.org')],
    phones: [item('1234'), item('567'), item('567')],
    addresses: [
      { city: 'york', postalCode: '123', street: '12  South Rd ', label: 'work', state: '' },
      { ...home, poBox: '9' }, { label: 'home' },
    ],
    websites: [item('https://example.org/a')], im: [item('@ada'), item('@kay')],
    categories: ['family', 'Friends'], organization: { company: 'B', jobTitle: 'Engineer' },
    personal: { birthday: '1991-02-02', spouse: 'Sam' }, isFavorite: true,
  })
  const third = record(9, { photo: 'data:image/png;base64,YQ==', categories: ['Club'] })
  const before = structuredClone([primary, duplicate, third])
  const merged = mergeContactsLosslessly(primary, [duplicate, third])
  assert.deepEqual(merged, record(7, {
    ...primary.card,
    emails: [item('Me@example.org'), item('other@example.org')],
    phones: [item('+1 234', 'mobile'), item('567')],
    addresses: [home, { ...home, poBox: '9' }],
    websites: [item('https://example.org/A'), item('https://example.org/a')],
    im: [item('@ada'), item('@kay')], categories: ['Family', 'Friends', 'Club'],
    organization: { company: 'A', jobTitle: 'Engineer' },
    personal: { birthday: '1990-01-01', spouse: 'Sam' },
    isFavorite: true, photo: third.card.photo,
  }))
  merged.card.emails[1].value = 'edited'
  merged.card.addresses[0].city = 'edited'
  merged.card.name.first = 'edited'
  assert.deepEqual([primary, duplicate, third], before)
})

test('joins complete notes, preserves internal lines and stays stable on repeated merges', () => {
  const primary = { personal: { notes: ' Call\r\nMonday ' } }
  const duplicates = ['Call\nMonday', 'Call', ' ', 'One\n\nTwo\n\nOne'].map((notes) => ({ personal: { notes } }))
  const result = mergeContactsLosslessly(primary, duplicates)
  assert.equal(result.personal.notes, 'Call\nMonday\n\nCall\n\nOne\n\nTwo\n\nOne')
  assert.deepEqual(mergeContactsLosslessly(result, duplicates), result)
})

test('supports standalone cards, string entries, tags and list IDs without losing a primary photo', () => {
  const primary = { id: 2, photo: 'original', tags: ['Home'], lists: [1], notes: 'First', favorite: false }
  const result = mergeContactsLosslessly(primary, [
    { photo: 'second', tags: ['home', 'Work'], lists: [1, 2], notes: 'Second', favorite: true },
    { notes: 'First', emails: ['a@b.co', 'A@B.CO'], phones: ['+123', '123'], name: 'Ada' },
  ])
  assert.deepEqual(result, {
    ...primary, tags: ['Home', 'Work'], lists: [1, 2], notes: 'First\n\nSecond', favorite: true,
    emails: ['a@b.co'], phones: ['+123'], name: 'Ada',
  })
  assert.deepEqual(mergeContactsLosslessly({}), {})
  assert.deepEqual(mergeContactsLosslessly({ isFavorite: true }, [{ isFavorite: false }]), { isFavorite: true })
})

test('does not link unrelated contacts by a partial structured name or fabricate a new full name', () => {
  const first = { name: { first: 'Ada' } }
  const last = { name: { last: 'Kaya' } }
  assert.deepEqual(detectDuplicateGroups([first, { ...first }, last, { ...last }]), [])
  assert.deepEqual(mergeContactsLosslessly(first, [last]), first)
  const full = { name: { first: 'Jane', last: 'Doe' }, displayName: 'J. Doe' }
  assert.deepEqual(mergeContactsLosslessly({ name: { nickname: 'J' } }, [full]), {
    ...full, name: { ...full.name, nickname: 'J' },
  })
})

test('preserves unique paragraphs across prior merges, even if the other card was also merged', () => {
  const result = mergeContactsLosslessly({ notes: 'One\n\nTwo' }, [
    { notes: 'Two\r\n\r\nThree' }, { notes: 'Three\n\nFour' },
  ])
  assert.equal(result.notes, 'One\n\nTwo\n\nThree\n\nFour')
})

test('deduplicates lists by ID, retains distinct lists with the same name and does not mutate metadata', () => {
  const first = { list_id: 1, name: 'Project' }
  const second = { list_id: 2, name: 'Project' }
  const merged = mergeContactsLosslessly({ lists: [first] }, [{ lists: [second, { ...first }] }])
  assert.deepEqual(merged.lists, [first, second])
  assert.notEqual(merged.lists[1], second)
})
