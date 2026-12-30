// Only interpret JPEG framing. The compressed image is never decoded, and
// removing APP1 also removes EXIF orientation without rotating the pixels.
const SOI = 0xd8
const EOI = 0xd9
const SOS = 0xda
const APP1 = 0xe1
const APP13 = 0xed
const COM = 0xfe

function stripSegments(bytes) {
    if (bytes[0] !== 0xff || bytes[1] !== SOI) return null

    let offset = 2
    let sawScan = false
    let removedSegments = 0
    let output
    let copyFrom = 0
    let written = 0

    while (offset < bytes.length) {
        const start = offset
        if (bytes[offset] !== 0xff) return null
        while (bytes[offset] === 0xff) offset++ // marker fill bytes
        const marker = bytes[offset++]
        if (marker === EOI) {
            // Reject trailers (including concatenated images) instead of
            // making a privacy claim about data we haven't inspected.
            if (!sawScan || offset !== bytes.length) return null
            if (!output) return { bytes, stripped: false, removedSegments: 0, bytesSaved: 0 }
            output.set(bytes.subarray(copyFrom), written)
            written += bytes.length - copyFrom
            return {
                bytes: output.subarray(0, written),
                stripped: true,
                removedSegments,
                bytesSaved: bytes.length - written,
            }
        }
        if (marker === 0x01) continue // standalone TEM
        if (marker < 0xc0 || (marker >= 0xd0 && marker <= SOI) || offset + 2 > bytes.length) return null

        // Length includes its own two bytes, but not the marker.
        const length = (bytes[offset] << 8) | bytes[offset + 1]
        const end = offset + length
        if (length < 2 || end > bytes.length) return null

        if (marker === APP1 || marker === APP13 || marker === COM) {
            // Allocate once, only on the first removal. Copy entire ranges
            // between removals, never interpreting marker-like payload bytes.
            output ??= new Uint8Array(bytes.length)
            output.set(bytes.subarray(copyFrom, start), written)
            written += start - copyFrom
            copyFrom = end
            removedSegments++
        }

        offset = end
        if (marker !== SOS) continue
        const components = bytes[end - length + 2]
        if (!components || components > 4 || length !== 6 + 2 * components) return null
        sawScan = true
        // FF00 is a literal FF. Restart markers are part of the scan too.
        // Resume parsing at any other marker, including between progressive scans.
        while (offset < bytes.length) {
            const next = bytes.indexOf(0xff, offset)
            if (next < 0) return null
            offset = next
            while (bytes[offset] === 0xff) offset++
            const code = bytes[offset]
            if (code !== 0 && !(code >= 0xd0 && code <= 0xd7)) {
                if (next === end) return null
                offset = next
                break
            }
            offset++
        }
    }
    return null
}

/**
 * Strip APP1 (EXIF/GPS/XMP), APP13 (Photoshop/IPTC) and comments.
 * Never mutate the input or return a partial rewrite. Compose opts into
 * rejection so it can distinguish a malformed file from an already clean JPEG.
 */
export function stripJpegMetadata(input, { rejectMalformed = false } = {}) {
    const bytes = input instanceof ArrayBuffer ? new Uint8Array(input) : input
    const result = bytes instanceof Uint8Array && stripSegments(bytes)
    if (result) return result
    if (rejectMalformed) throw new Error('Invalid JPEG framing')
    return { bytes, stripped: false, removedSegments: 0, bytesSaved: 0 }
}
