// R2 storage service: one validate→store→key module reused by projects, quick jobs, profiles, chat.
// Objects are private; serve them back only through the authenticated /api/files/:key proxy.

import {
  EncryptedPDFError, ParseSpeeds, PDFArray, PDFDict, PDFDocument, PDFName,
  PDFObject, PDFRawStream, PDFRef, PDFStream,
} from 'pdf-lib'
import type { Env } from '../types'

// No SVG: user-supplied SVGs can carry <script> (stored XSS when served same-origin).
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp']
const DOC_TYPES = ['application/pdf']
const VIDEO_TYPES = ['video/mp4', 'video/quicktime', 'video/webm']
const MAX_BYTES = 10 * 1024 * 1024 // 10 MB (images + PDFs)
const MAX_VIDEO_BYTES = 100 * 1024 * 1024 // 100 MB (chat videos)
const SAFE_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
}

export type UploadPurpose = 'project' | 'quick_job' | 'junk_it' | 'profile' | 'portfolio' | 'chat' | 'verification' | 'transaction'

export function allowedMime(purpose: UploadPurpose): string[] {
  if (purpose === 'portfolio') return [...IMAGE_TYPES, ...VIDEO_TYPES]
  if (purpose === 'chat') return [...IMAGE_TYPES, ...DOC_TYPES, ...VIDEO_TYPES]
  if (purpose === 'verification') return [...IMAGE_TYPES, ...DOC_TYPES]
  return IMAGE_TYPES
}

export interface StoredObject { key: string; mime: string; size: number }

function ascii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.slice(start, start + length))
}

/** Reject a browser-supplied MIME type when the file signature does not match it. */
export function matchesFileSignature(mime: string, bytes: Uint8Array): boolean {
  if (mime === 'image/jpeg') return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
  if (mime === 'image/png') {
    return bytes.length >= 8
      && bytes[0] === 0x89 && ascii(bytes, 1, 3) === 'PNG'
      && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  }
  if (mime === 'image/gif') return ascii(bytes, 0, 6) === 'GIF87a' || ascii(bytes, 0, 6) === 'GIF89a'
  if (mime === 'image/webp') return ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP'
  if (mime === 'application/pdf') return ascii(bytes, 0, 5) === '%PDF-'
  if (mime === 'video/mp4' || mime === 'video/quicktime') return ascii(bytes, 4, 4) === 'ftyp'
  if (mime === 'video/webm') {
    return bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3
  }
  return false
}

/** Dec 16: strip photo metadata (EXIF/GPS/XMP/comments) server-side, so
 *  no upload path can store a home's exact coordinates. Bytes are edited
 *  at container level only — image data is never re-encoded. A JPEG's
 *  orientation is the one EXIF field kept (rewritten as a minimal EXIF),
 *  so photos do not turn sideways. Malformed containers return null. */
export function stripImageMetadata(mime: string, bytes: Uint8Array): Uint8Array | null {
  if (mime === 'image/jpeg') return stripJpeg(bytes)
  if (mime === 'image/png') return stripPng(bytes)
  if (mime === 'image/webp') return stripWebp(bytes)
  if (mime === 'image/gif') return stripGif(bytes)
  return bytes
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0))
  let at = 0
  for (const x of parts) { out.set(x, at); at += x.length }
  return out
}

function jpegOrientation(seg: Uint8Array): number {
  // seg = APP1 payload starting "Exif\0\0"; read IFD0 tag 0x0112 only.
  try {
    if (ascii(seg, 0, 4) !== 'Exif' || seg.length < 14) return 1
    const t = 6
    const le = seg[t] === 0x49 && seg[t + 1] === 0x49
    const u16 = (o: number) => le ? seg[o] | (seg[o + 1] << 8) : (seg[o] << 8) | seg[o + 1]
    const u32 = (o: number) => le
      ? (seg[o] | (seg[o + 1] << 8) | (seg[o + 2] << 16) | (seg[o + 3] << 24)) >>> 0
      : ((seg[o] << 24) | (seg[o + 1] << 16) | (seg[o + 2] << 8) | seg[o + 3]) >>> 0
    const ifd = t + u32(t + 4)
    if (ifd + 2 > seg.length) return 1
    const n = u16(ifd)
    for (let i = 0; i < n; i++) {
      const e = ifd + 2 + i * 12
      if (e + 12 > seg.length) break
      if (u16(e) === 0x0112) { const v = u16(e + 8); return v >= 1 && v <= 8 ? v : 1 }
    }
  } catch { /* orientation is best-effort */ }
  return 1
}

function minimalExifApp1(orientation: number): Uint8Array {
  // APP1, "Exif\0\0", little-endian TIFF, one IFD0 entry: orientation.
  const b = new Uint8Array(36)
  b.set([0xff, 0xe1, 0x00, 0x22], 0)
  b.set([0x45, 0x78, 0x69, 0x66, 0, 0], 4)
  b.set([0x49, 0x49, 42, 0, 8, 0, 0, 0], 10)
  b.set([1, 0], 18)
  b.set([0x12, 0x01, 3, 0, 1, 0, 0, 0, orientation, 0, 0, 0], 20)
  return b
}

function stripJpeg(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  const parts: Uint8Array[] = [bytes.slice(0, 2)]
  let i = 2
  let orientation = 1
  let inserted = false
  while (i < bytes.length) {
    if (bytes[i] !== 0xff) return null
    let j = i + 1
    while (j < bytes.length && bytes[j] === 0xff) j++
    if (j >= bytes.length) return null
    const marker = bytes[j]
    if (marker === 0xd9) { parts.push(bytes.slice(i, j + 1)); i = j + 1; break }
    if (marker === 0xda) { // SOS: rest is scan data, keep verbatim
      if (orientation > 1 && !inserted) parts.push(minimalExifApp1(orientation))
      parts.push(bytes.slice(i)); i = bytes.length; break
    }
    if (marker >= 0xd0 && marker <= 0xd8) { parts.push(bytes.slice(i, j + 1)); i = j + 1; continue }
    if (j + 3 > bytes.length) return null
    const len = (bytes[j + 1] << 8) | bytes[j + 2]
    if (len < 2 || j + 1 + len > bytes.length) return null
    const segEnd = j + 1 + len
    // Drop APP1 (EXIF/XMP), APP13 (Photoshop/IPTC), APP12, COM.
    if (marker === 0xe1) orientation = jpegOrientation(bytes.slice(j + 3, segEnd)) || orientation
    else if (marker !== 0xed && marker !== 0xec && marker !== 0xfe) parts.push(bytes.slice(i, segEnd))
    i = segEnd
  }
  return concat(parts)
}

function stripPng(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 8) return null
  const parts: Uint8Array[] = [bytes.slice(0, 8)]
  let i = 8
  while (i + 12 <= bytes.length) {
    const len = ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]) >>> 0
    const type = ascii(bytes, i + 4, 4)
    const end = i + 12 + len
    if (end > bytes.length) return null
    if (!['eXIf', 'tEXt', 'iTXt', 'zTXt', 'tIME'].includes(type)) parts.push(bytes.slice(i, end))
    i = end
    if (type === 'IEND') break
  }
  return concat(parts)
}

function stripWebp(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 12 || ascii(bytes, 0, 4) !== 'RIFF') return null
  const parts: Uint8Array[] = []
  let i = 12
  while (i + 8 <= bytes.length) {
    const type = ascii(bytes, i, 4)
    const len = (bytes[i + 4] | (bytes[i + 5] << 8) | (bytes[i + 6] << 16) | (bytes[i + 7] << 24)) >>> 0
    const end = i + 8 + len + (len % 2)
    if (end > bytes.length) return null
    if (type !== 'EXIF' && type !== 'XMP ') {
      const chunk = bytes.slice(i, end)
      // Clear VP8X EXIF/XMP feature bits so decoders expect no such chunks.
      if (type === 'VP8X' && chunk.length > 8) chunk[8] &= ~0x0c
      parts.push(chunk)
    }
    i = end
  }
  const body = concat(parts)
  const head = bytes.slice(0, 12)
  const size = 4 + body.length
  head[4] = size & 0xff; head[5] = (size >> 8) & 0xff
  head[6] = (size >> 16) & 0xff; head[7] = (size >> 24) & 0xff
  return concat([head, body])
}

function stripGif(bytes: Uint8Array): Uint8Array | null {
  // Dec 16: a GIF has no EXIF, but comment, plain-text and application
  // extensions can carry free text and XMP ("XMP DataXMP"). Walk the real
  // block structure and keep only the header/colour table, image frames
  // verbatim, a standard graphics-control extension (delay, disposal,
  // transparency) and a standard looping extension. Anything that does
  // not parse as blocks is refused, never guessed at; bytes after the
  // trailer are dropped with it.
  if (bytes.length < 13 || (ascii(bytes, 0, 6) !== 'GIF87a' && ascii(bytes, 0, 6) !== 'GIF89a')) return null
  let i = 13 // header + logical screen descriptor
  if (bytes[10] & 0x80) i += 3 * 2 ** ((bytes[10] & 7) + 1) // global colour table
  if (i > bytes.length) return null
  const parts: Uint8Array[] = [bytes.slice(0, i)]
  const subBlocksEnd = (start: number): number | null => {
    let j = start
    for (;;) {
      if (j >= bytes.length) return null
      const n = bytes[j++]
      if (n === 0) return j
      j += n
      if (j > bytes.length) return null
    }
  }
  let frames = 0
  while (i < bytes.length) {
    const block = bytes[i]
    if (block === 0x3b) break // trailer: anything after it goes
    if (block === 0x2c) { // image descriptor + optional local table + LZW data
      if (i + 10 > bytes.length) return null
      let j = i + 10
      if (bytes[i + 9] & 0x80) j += 3 * 2 ** ((bytes[i + 9] & 7) + 1)
      if (j >= bytes.length) return null
      const end = subBlocksEnd(j + 1) // skip the LZW minimum code size
      if (end === null) return null
      parts.push(bytes.slice(i, end)); frames++; i = end; continue
    }
    if (block === 0x21) { // extension
      if (i + 2 > bytes.length) return null
      const label = bytes[i + 1]
      const end = subBlocksEnd(i + 2)
      if (end === null) return null
      // Exact standard shapes only, so extra sub-blocks cannot smuggle
      // text in behind a control or looping extension.
      const control = label === 0xf9 && end - i === 8 && bytes[i + 2] === 4
      const looping = label === 0xff && end - i === 19 && bytes[i + 2] === 11
        && ['NETSCAPE2.0', 'ANIMEXTS1.0'].includes(ascii(bytes, i + 3, 11))
        && bytes[i + 14] === 3 && bytes[i + 15] === 1
      if (control || looping) parts.push(bytes.slice(i, end))
      i = end; continue
    }
    return null
  }
  if (frames === 0) return null
  parts.push(new Uint8Array([0x3b]))
  return concat(parts)
}

/** Dec 16: strip a PDF's document details before it is stored — the
 *  Info dictionary (title, author, creator, dates), every XMP /Metadata
 *  stream (document, page and image), application /PieceInfo, the trailer
 *  ID, objects nothing points at any more, and the EXIF inside embedded
 *  JPEG (DCTDecode) photos. Page content, forms and attachments are the
 *  document itself and stay. A signed PDF is the one exception: its
 *  details are part of the signed record, and changing a byte would
 *  break the signature, so a signed contract is kept exactly as signed
 *  rather than refused or damaged (PDFs only reach private chat and
 *  verification, never a public page). A password-protected PDF cannot
 *  be read at all, so it is refused with a plain reason; so is a PDF
 *  that does not parse. pdf-lib is already in
 *  the Worker for invoice PDFs — no new dependency. */
export async function stripPdfMetadata(
  bytes: Uint8Array,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; error: string }> {
  const unreadable = { ok: false as const, error: 'That PDF could not be read. Try another one.' }
  let doc: PDFDocument
  let pages: number
  try {
    doc = await PDFDocument.load(bytes, {
      updateMetadata: false, parseSpeed: ParseSpeeds.Fastest, throwOnInvalidObject: true,
    })
    pages = doc.getPageCount()
  } catch (e) {
    // pdf-lib's ES5 error classes do not survive instanceof everywhere.
    if (e instanceof EncryptedPDFError || (e instanceof Error && e.message.includes('is encrypted'))) {
      return { ok: false, error: 'That PDF is password-protected. Upload a copy without a password.' }
    }
    return unreadable
  }
  if (pages === 0) return unreadable
  const context = doc.context
  const name = (s: string) => PDFName.of(s)

  // One walk over every dictionary, direct or indirect: a /ByteRange is a
  // real signature (an empty signature field has none), and /Metadata and
  // /PieceInfo come out wherever they sit.
  let signed = false
  const walkDicts = (root: PDFObject | undefined): void => {
    const stack: (PDFObject | undefined)[] = [root]
    while (stack.length) {
      const value = stack.pop()
      if (!value || value instanceof PDFRef) continue
      if (value instanceof PDFStream) { stack.push(value.dict); continue }
      if (value instanceof PDFArray) { stack.push(...value.asArray()); continue }
      if (!(value instanceof PDFDict)) continue
      // p454 (audit 76): a bare /ByteRange key used to mark the whole
      // file 'signed' and skip cleaning -- anyone could fake the mark.
      // A real signature dictionary also carries its /Contents bytes
      // and a /SubFilter naming the encoding.
      const br = value.get(name('ByteRange'))
      if (br instanceof PDFArray && br.size() === 4 && value.has(name('Contents')) && value.has(name('SubFilter'))) signed = true
      value.delete(name('Metadata'))
      value.delete(name('PieceInfo'))
      stack.push(...value.values())
    }
  }
  for (const [, object] of context.enumerateIndirectObjects()) walkDicts(object)
  // Signed: the original bytes, untouched. Refusing would block real
  // signed contracts and rewriting would invalidate them; the details in
  // a signed record are what the signer signed.
  if (signed) return { ok: true, bytes }

  // Embedded JPEG photos keep their picture, not their EXIF/GPS. A JPEG
  // stream that does not parse means the PDF cannot be cleaned safely.
  for (const [ref, object] of context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFRawStream)) continue
    const filter = context.lookup(object.dict.get(name('Filter')))
    const filters = filter instanceof PDFArray ? filter.asArray().map((x) => context.lookup(x)) : [filter]
    if (filters.length !== 1 || !(filters[0] instanceof PDFName) || filters[0].asString() !== '/DCTDecode') continue
    const stripped = stripJpeg(object.getContents())
    if (!stripped) return unreadable
    context.assign(ref, PDFRawStream.of(object.dict, stripped))
  }

  delete context.trailerInfo.Info
  delete context.trailerInfo.ID
  // Drop every object the document no longer points at, so the deleted
  // Info/XMP objects (and any older hidden copies) are not written back.
  const reachable = new Set<string>()
  const stack: (PDFObject | undefined)[] = [context.trailerInfo.Root]
  while (stack.length) {
    const value = stack.pop()
    if (!value) continue
    if (value instanceof PDFRef) {
      if (reachable.has(value.tag)) continue
      reachable.add(value.tag)
      stack.push(context.lookup(value))
    } else if (value instanceof PDFStream) stack.push(value.dict)
    else if (value instanceof PDFArray) stack.push(...value.asArray())
    else if (value instanceof PDFDict) stack.push(...value.values())
  }
  for (const [ref] of context.enumerateIndirectObjects()) {
    if (!reachable.has(ref.tag)) context.delete(ref)
  }

  try {
    // Form appearances are left exactly as the author made them.
    const out = await doc.save({ useObjectStreams: false, addDefaultPage: false, updateFieldAppearances: false })
    const again = await PDFDocument.load(out, { updateMetadata: false, parseSpeed: ParseSpeeds.Fastest })
    if (again.getPageCount() !== pages) return unreadable
    return { ok: true, bytes: out }
  } catch {
    return unreadable
  }
}

/** Dec 16: strip video container details (phone GPS, device, dates, tags)
 *  before a video is stored. Nothing is re-encoded and the file keeps its
 *  exact size and layout: an MP4/MOV metadata box becomes a zeroed 'free'
 *  box of the same size and a WebM metadata element a zeroed Void of the
 *  same size, so the absolute chunk offsets (stco/co64), Cues and SeekHead
 *  that players jump by stay true. Only small headers are read, through
 *  Blob slices, and the result is a Blob of the original slices — a 100MB
 *  video is never copied into the Worker's memory. A container that does
 *  not parse is refused rather than stored uncleaned. Words burned into
 *  the picture, subtitles and the compressed tracks themselves are the
 *  video, not container details, and are not touched. */
interface FileEdit { start: number; end: number; parts: (Uint8Array | { zeros: number })[] }

function applyFileEdits(file: Blob, edits: FileEdit[], mime: string): Blob | null {
  const parts: (Uint8Array | Blob)[] = []
  const zeroBlock = new Uint8Array(64 * 1024)
  let at = 0
  for (const edit of [...edits].sort((a, b) => a.start - b.start)) {
    if (edit.start < at || edit.end < edit.start || edit.end > file.size) return null
    let written = 0
    if (edit.start > at) parts.push(file.slice(at, edit.start))
    for (const part of edit.parts) {
      if (part instanceof Uint8Array) { parts.push(part); written += part.length; continue }
      written += part.zeros
      for (let n = part.zeros; n > 0; n -= zeroBlock.length) {
        parts.push(n >= zeroBlock.length ? zeroBlock : zeroBlock.subarray(0, n))
      }
    }
    if (written !== edit.end - edit.start) return null
    at = edit.end
  }
  if (at < file.size) parts.push(file.slice(at))
  const out = new Blob(parts, { type: mime })
  return out.size === file.size ? out : null
}

type SliceReader = (start: number, length: number) => Promise<Uint8Array>

async function mp4MetadataEdits(size: number, read: SliceReader): Promise<FileEdit[] | null> {
  // udta/meta are where phones put GPS (©xyz, com.apple.quicktime.location),
  // uuid carries XMP, id32/emsg tags and events, prft a wall clock, cprt/
  // loci/thmb text and thumbnails, and any ©xxx box is a QuickTime
  // annotation. free/skip can hide old bytes, so they are zeroed too.
  const drop = new Set(['udta', 'meta', 'uuid', 'XMP_', 'id32', 'emsg', 'prft', 'cprt', 'loci', 'thmb', 'free', 'skip', 'wide'])
  const containers = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'mvex', 'moof', 'traf', 'mfra'])
  const edits: FileEdit[] = []
  const free = new TextEncoder().encode('free')
  let sawMovie = false
  let sawData = false

  const walk = async (start: number, end: number, depth: number): Promise<boolean> => {
    let i = start
    while (i < end) {
      if (end - i < 8 || depth > 8) return false
      const head = await read(i, Math.min(16, end - i))
      const size32 = ((head[0] << 24) | (head[1] << 16) | (head[2] << 8) | head[3]) >>> 0
      const type = ascii(head, 4, 4)
      let header = 8
      let boxSize = size32
      if (size32 === 1) { // 64-bit large size
        if (head.length < 16) return false
        const large = new DataView(head.buffer, head.byteOffset).getBigUint64(8)
        if (large > BigInt(end - i)) return false
        boxSize = Number(large); header = 16
      } else if (size32 === 0) boxSize = end - i // runs to the end of its parent
      if (boxSize < header || i + boxSize > end) return false
      const boxEnd = i + boxSize
      if (depth === 0 && type === 'moov') sawMovie = true
      if (depth === 0 && type === 'mdat') sawData = true
      if (type === 'cmov') return false // compressed movie header: cannot be inspected
      if (drop.has(type) || head[4] === 0xa9) {
        if (type !== 'free') edits.push({ start: i + 4, end: i + 8, parts: [free] })
        if (boxEnd > i + header) edits.push({ start: i + header, end: boxEnd, parts: [{ zeros: boxSize - header }] })
      } else if (type === 'mvhd' || type === 'tkhd' || type === 'mdhd') {
        // Creation and modification clocks only; durations and ids stay.
        const version = (await read(i + header, 1))[0]
        const dates = version === 1 ? 16 : 8
        if (version > 1 || i + header + 4 + dates > boxEnd) return false
        edits.push({ start: i + header + 4, end: i + header + 4 + dates, parts: [{ zeros: dates }] })
      } else if (containers.has(type)) {
        if (!(await walk(i + header, boxEnd, depth + 1))) return false
      }
      i = boxEnd
    }
    return i === end
  }
  return (await walk(0, size, 0)) && sawMovie && sawData ? edits : null
}

async function webmMetadataEdits(size: number, read: SliceReader): Promise<FileEdit[] | null> {
  const EBML = 0x1a45dfa3, SEGMENT = 0x18538067, SEEK_HEAD = 0x114d9b74, INFO = 0x1549a966
  const TRACKS = 0x1654ae6b, TRACK_ENTRY = 0xae, CLUSTER = 0x1f43b675, CUES = 0x1c53bb6b
  const ATTACHMENTS = 0x1941a469, CHAPTERS = 0x1043a770, TAGS = 0x1254c367, VOID = 0xec, CRC = 0xbf
  const segmentLevel = new Set([SEEK_HEAD, INFO, TRACKS, CLUSTER, CUES, ATTACHMENTS, CHAPTERS, TAGS])
  // Segment ids and file names, date, title, and the writing apps. The
  // time scale and duration are playback, and stay. A CRC over a box we
  // change would no longer match, so CRCs go with the details.
  const infoDrop = new Set([CRC, 0x73a4, 0x7384, 0x3cb923, 0x3c83ab, 0x3eb923, 0x3e83bb, 0x4444, 0x4461, 0x7ba9, 0x4d80, 0x5741])
  const trackDrop = new Set([CRC, 0x536e, 0x258688, 0x7446]) // name, codec name, attachment link
  const edits: FileEdit[] = []

  interface Element { id: number; start: number; body: number; end: number | null }
  const elementAt = async (start: number, limit: number): Promise<Element | null> => {
    const bytes = await read(start, Math.min(12, limit - start))
    const vintLength = (b: number, max: number) => {
      for (let n = 1; n <= max; n++) if (b & (0x80 >> (n - 1))) return n
      return 0
    }
    if (bytes.length < 2) return null
    const idLength = vintLength(bytes[0], 4)
    if (!idLength || idLength >= bytes.length) return null
    let id = 0
    for (let n = 0; n < idLength; n++) id = id * 256 + bytes[n]
    const sizeLength = vintLength(bytes[idLength], 8)
    if (!sizeLength || idLength + sizeLength > bytes.length) return null
    const body = start + idLength + sizeLength
    const mask = 0xff >> sizeLength
    let value = bytes[idLength] & mask
    let unknown = value === mask
    for (let n = 1; n < sizeLength; n++) {
      if (bytes[idLength + n] !== 0xff) unknown = false
      value = value * 256 + bytes[idLength + n]
    }
    if (unknown) return { id, start, body, end: null }
    return body + value <= limit ? { id, start, body, end: body + value } : null
  }
  const voidOut = (el: Element & { end: number }) => {
    const total = el.end - el.start
    for (let n = 1; n <= 8; n++) {
      const payload = total - 1 - n
      if (payload < 0 || payload >= 2 ** (7 * n) - 1) continue
      const head = new Uint8Array(1 + n)
      head[0] = VOID
      for (let k = n, v = payload; k >= 1; k--) { head[k] = v % 256; v = Math.floor(v / 256) }
      head[1] |= 1 << (8 - n)
      edits.push({ start: el.start, end: el.end, parts: [head, { zeros: payload }] })
      return
    }
  }
  const zeroVoid = (el: Element & { end: number }) => {
    if (el.end > el.body) edits.push({ start: el.body, end: el.end, parts: [{ zeros: el.end - el.body }] })
  }
  // Known-size children of one box; the handler says what each one is.
  const children = async (
    start: number, end: number, handle: (el: Element & { end: number }) => Promise<boolean>,
  ): Promise<boolean> => {
    let i = start
    while (i < end) {
      const el = await elementAt(i, end)
      if (!el || el.end === null) return false
      if (el.id === VOID) zeroVoid(el as Element & { end: number })
      else if (!(await handle(el as Element & { end: number }))) return false
      i = el.end
    }
    return i === end
  }
  const dropChildren = (drop: Set<number>) => async (el: Element & { end: number }) => {
    if (drop.has(el.id)) voidOut(el)
    return true
  }

  let sawSegment = false
  let sawTracks = false
  let sawCluster = false
  const segment = async (start: number, end: number): Promise<boolean> => {
    let i = start
    while (i < end) {
      const el = await elementAt(i, end)
      if (!el) return false
      if (el.id === CLUSTER && el.end === null) {
        // A streaming cluster ends where the next segment box begins.
        sawCluster = true
        let j = el.body
        while (j < end) {
          const child = await elementAt(j, end)
          if (!child) return false
          if (segmentLevel.has(child.id)) break
          if (child.end === null) return false
          j = child.end
        }
        i = j; continue
      }
      if (el.end === null) return false
      const box = el as Element & { end: number }
      if (el.id === VOID) zeroVoid(box)
      else if (el.id === TAGS || el.id === ATTACHMENTS || el.id === CRC) voidOut(box)
      else if (el.id === INFO) { if (!(await children(el.body, box.end, dropChildren(infoDrop)))) return false }
      else if (el.id === TRACKS) {
        sawTracks = true
        const ok = await children(el.body, box.end, async (track) => {
          if (track.id === CRC) { voidOut(track); return true }
          return track.id !== TRACK_ENTRY || children(track.body, track.end, dropChildren(trackDrop))
        })
        if (!ok) return false
      } else if (el.id === CLUSTER) sawCluster = true
      i = box.end
    }
    return i === end
  }

  let i = 0
  while (i < size) {
    const el = await elementAt(i, size)
    if (!el) return null
    if (el.id === SEGMENT) {
      const end = el.end ?? size
      if (!(await segment(el.body, end))) return null
      sawSegment = true; i = end; continue
    }
    if (el.end === null || (el.id !== EBML && el.id !== VOID && el.id !== CRC)) return null
    if (el.id === VOID) zeroVoid(el as Element & { end: number })
    if (el.id === CRC) voidOut(el as Element & { end: number })
    i = el.end
  }
  return sawSegment && sawTracks && sawCluster ? edits : null
}

export async function stripVideoMetadata(file: Blob, mime: string): Promise<Blob | null> {
  const read: SliceReader = async (start, length) =>
    new Uint8Array(await file.slice(start, start + length).arrayBuffer())
  const edits = mime === 'video/webm'
    ? await webmMetadataEdits(file.size, read)
    : await mp4MetadataEdits(file.size, read)
  return edits ? applyFileEdits(file, edits, mime) : null
}

export async function storeFile(
  env: Env, file: File, purpose: UploadPurpose,
): Promise<{ ok: true; object: StoredObject } | { ok: false; error: string; status: number }> {
  if (!file) return { ok: false, error: 'No file provided', status: 400 }
  if (!allowedMime(purpose).includes(file.type)) {
    return { ok: false, error: `Unsupported file type: ${file.type}`, status: 415 }
  }
  const isVideo = file.type.startsWith('video/')
  const max = isVideo ? MAX_VIDEO_BYTES : MAX_BYTES
  if (file.size > max) {
    return { ok: false, error: `File too large (max ${isVideo ? '100MB' : '10MB'})`, status: 413 }
  }

  const prefix = new Uint8Array(await file.slice(0, 32).arrayBuffer())
  if (!matchesFileSignature(file.type, prefix)) {
    return { ok: false, error: 'File contents do not match the selected file type', status: 415 }
  }

  const ext = SAFE_EXT[file.type] || 'bin'
  const key = `${purpose}/${crypto.randomUUID()}.${ext}`
  if (file.type.startsWith('image/')) {
    // Images are capped at 10MB: strip metadata before anything is stored.
    const stripped = stripImageMetadata(file.type, new Uint8Array(await file.arrayBuffer()))
    if (!stripped) return { ok: false, error: 'That photo could not be read. Try another one.', status: 415 }
    await env.MEDIA.put(key, stripped, { httpMetadata: { contentType: file.type } })
    return { ok: true, object: { key, mime: file.type, size: stripped.length } }
  }
  if (file.type === 'application/pdf') {
    const stripped = await stripPdfMetadata(new Uint8Array(await file.arrayBuffer()))
    if (!stripped.ok) return { ok: false, error: stripped.error, status: 415 }
    await env.MEDIA.put(key, stripped.bytes, { httpMetadata: { contentType: file.type } })
    return { ok: true, object: { key, mime: file.type, size: stripped.bytes.length } }
  }
  // Video details are zeroed in place from Blob slices (see above), so a
  // 100MB video still reaches R2 without an arrayBuffer() copy.
  const stripped = await stripVideoMetadata(file, file.type)
  if (!stripped) return { ok: false, error: 'That video could not be read. Try another one.', status: 415 }
  await env.MEDIA.put(key, stripped, { httpMetadata: { contentType: file.type } })
  return { ok: true, object: { key, mime: file.type, size: stripped.size } }
}

export async function getObject(
  env: Env, key: string, range?: { offset: number; length?: number } | { suffix: number },
): Promise<R2ObjectBody | null> {
  return range ? env.MEDIA.get(key, { range }) : env.MEDIA.get(key)
}

/** Parse a single-range `Range: bytes=...` header. Anything else
 * (multi-range, other units, malformed) returns null and the caller
 * serves the whole object, which is always legal. */
export function parseRangeHeader(header: string | null | undefined): { offset: number; length?: number } | { suffix: number } | null {
  if (!header) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!m) return null
  const [, start, end] = m
  if (start === '' && end === '') return null
  if (start === '') {
    const suffix = Number(end)
    return suffix > 0 ? { suffix } : null
  }
  const offset = Number(start)
  if (end === '') return { offset }
  const last = Number(end)
  if (last < offset) return null
  return { offset, length: last - offset + 1 }
}

export async function deleteObject(env: Env, key: string): Promise<void> {
  await env.MEDIA.delete(key)
}
