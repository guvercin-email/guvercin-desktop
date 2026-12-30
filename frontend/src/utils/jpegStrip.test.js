import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { stripJpegMetadata } from './jpegStrip.js'
import { prepareComposeAttachments, wasJpegCleaned } from './composeAttachments.js'

const soi = [0xff, 0xd8]
const eoi = [0xff, 0xd9]
const ascii = (text) => [...new TextEncoder().encode(text)]
function segment(marker, payload) {
    const size = payload.length + 2
    return [0xff, marker, size >> 8, size & 255, ...payload]
}
const jpeg = (...parts) => new Uint8Array([...soi, ...parts.flat(), ...eoi])
const jfif = segment(0xe0, ascii('JFIF\0'))
const icc = segment(0xe2, [...ascii('ICC_PROFILE\0'), 1, 1, 0xff, 0xe1, 0xff, 0xd9])
const exif = segment(0xe1, [
    ...ascii('Exif\0\0II'), 42, 0, 8, 0, 0, 0, 1, 0,
    0x12, 0x01, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, // orientation 6
    0, 0, 0, 0, ...ascii('GPS Latitude 40.7'), ...soi, ...eoi,
])
const xmp = segment(0xe1, ascii('http://ns.adobe.com/xap/1.0/\0GPSLongitude'))
const iptc = segment(0xed, ascii('Photoshop 3.0\0IPTC'))
const comment = segment(0xfe, ascii('Private comment'))
const sos = segment(0xda, [1, 1, 0, 0, 63, 0])
const scan = [...sos, 0x11, 0xff, 0, 0xe1, 0xff, 0xd0, 0x42, 0xff, 0xff, 0xd7, 0x22]
const original = jpeg(jfif, exif, xmp, icc, iptc, comment, scan)
const clean = jpeg(jfif, icc, scan)

test('removes EXIF including orientation, GPS, XMP, IPTC and COM without changing JFIF, ICC or scan bytes', () => {
    const before = original.slice()
    const result = stripJpegMetadata(original)
    assert.deepEqual(result, {
        bytes: clean, stripped: true, removedSegments: 4, bytesSaved: original.length - clean.length,
    })
    assert.deepEqual(original, before)
    assert.doesNotMatch(new TextDecoder().decode(result.bytes), /Exif|GPS|Photoshop|IPTC|Private/)
    assert.equal(stripJpegMetadata(result.bytes, { rejectMalformed: true }).bytes, result.bytes)
})

test('removes metadata between and after progressive scans, preserving other APP markers and tables', () => {
    const apps = Array.from({ length: 16 }, (_, i) => i)
        .filter((i) => i !== 1 && i !== 13).map((i) => segment(0xe0 + i, [i]))
    const table = segment(0xc4, [0xff, 0xfe, 0xff, 0xda])
    const input = jpeg(...apps, scan, [0xff], exif, table, comment, scan, iptc)
    const result = stripJpegMetadata(input.buffer)
    assert.equal(result.removedSegments, 3)
    assert.deepEqual(result.bytes, jpeg(...apps, scan, table, scan))
})

test('accepts full 16-bit segment lengths and returns the exact bundled demo JPEG', () => {
    const photo = readFileSync(new URL('../demo/files/harbour.jpg', import.meta.url))
    const metadata = segment(0xe1, new Array(65533).fill(0xff))
    const result = stripJpegMetadata(new Uint8Array([...soi, ...metadata, ...photo.subarray(2)]))
    assert.deepEqual(result.bytes, new Uint8Array(photo))
    assert.equal(result.bytesSaved, 65537)
})

function assertUnchanged(bytes) {
    const before = bytes.slice()
    const result = stripJpegMetadata(bytes)
    assert.deepEqual(result, { bytes: before, stripped: false, removedSegments: 0, bytesSaved: 0 })
    assert.equal(result.bytes, bytes)
    assert.throws(() => stripJpegMetadata(bytes, { rejectMalformed: true }), /Invalid JPEG/)
}

test('every truncation, including after metadata removal or inside escaped scan data, fails atomically', () => {
    for (let i = 0; i < original.length; i++) assertUnchanged(original.subarray(0, i))
})

test('rejects malformed markers, lengths, scans, non-JPEG input and unparsed trailers', () => {
    for (const bytes of [
        new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
        jpeg(exif), jpeg(exif, soi, scan), jpeg(exif, [0xff, 0xd0], scan),
        jpeg(exif, [0x42], scan), jpeg(exif, [0xff, 0, 0, 2], scan),
        jpeg(exif, [0xff, 0xe1, 0, 0], scan), jpeg(exif, [0xff, 0xed, 0, 1], scan),
        jpeg(exif, [0xff, 0xfe, 0xff, 0xff], scan), jpeg(exif, sos),
        jpeg(exif, segment(0xda, [2, 1, 0, 0, 63, 0]), [0x11]),
        new Uint8Array([...original, ...exif]),
    ]) assertUnchanged(bytes)
})

test('attachment conversion handles multiple base64 chunks and never labels unchanged files as cleaned', () => {
    const largeScan = [...scan, ...new Array(50000).fill(123)]
    const photo = { id: '1', name: 'photo', base64: Buffer.from(jpeg(exif, largeScan)).toString('base64') }
    const alreadyClean = { id: '2', name: 'clean.jpeg', base64: Buffer.from(clean).toString('base64') }
    const pdf = { id: '3', name: 'file.pdf', base64: 'JVBERg==' }
    const invalid = { id: '4', name: 'broken.jpg', base64: '???' }
    const { attachments, skipped } = prepareComposeAttachments([photo, alreadyClean, pdf, invalid])
    assert.deepEqual(skipped, [invalid.name])
    assert.deepEqual(attachments.map(wasJpegCleaned), [true, false, false])
    assert.equal(attachments[0].base64, Buffer.from(jpeg(largeScan)).toString('base64'))
    assert.equal(attachments[1].base64, alreadyClean.base64)
    assert.equal(attachments[2], pdf)
    assert.equal(prepareComposeAttachments([photo], false).attachments[0], photo)
})
