import assert from 'node:assert/strict'
import test from 'node:test'
import { PDFDocument, PDFName, PDFString } from 'pdf-lib'
import { storeFile, stripImageMetadata, stripPdfMetadata, stripVideoMetadata } from './services/storage'

// Dec 16: GIF, PDF and video details are stripped on upload, like photo
// EXIF before them. Synthetic containers with planted secrets: the picture,
// pages and tracks must survive byte for byte where the format allows it,
// a broken file must be refused, and a signed contract must stay exact.

const bytes = (...parts: (Uint8Array | number[] | string)[]) => Buffer.concat(
  parts.map((p) => typeof p === 'string' ? Buffer.from(p) : Buffer.from(p as any)),
)
const has = (b: Uint8Array, s: string) => Buffer.from(b).includes(s)

// ---------- GIF ----------

const gifHeader = bytes('GIF89a', [1, 0, 1, 0, 0x80, 0, 0], [0, 0, 0, 255, 255, 255])
const gifLoop = bytes([0x21, 0xff, 11], 'NETSCAPE2.0', [3, 1, 0, 0, 0])
const gifControl = new Uint8Array([0x21, 0xf9, 4, 0, 10, 0, 0, 0])
const gifFrame = new Uint8Array([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 1, 0])
// A frame carrying its own colour table must survive too.
const gifLocalFrame = bytes([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x80], [1, 2, 3, 4, 5, 6], [2, 2, 0x44, 1, 0])
const subBlocks = (s: string) => bytes([s.length], s, [0])

test('GIF: comments, XMP, plain text and trailing bytes go; animation stays exact', () => {
  const gif = bytes(
    gifHeader, gifLoop,
    [0x21, 0xfe], subBlocks('GPS-SECRET-COMMENT'),
    [0x21, 0xff, 11], 'XMP DataXMP', subBlocks('GPS-SECRET-XMP'),
    [0x21, 0x01, 12], new Uint8Array(12), subBlocks('GPS-SECRET-TEXT'),
    [0x21, 0x99], subBlocks('GPS-SECRET-UNKNOWN'),
    gifControl, gifFrame, gifControl, gifLocalFrame, [0x3b], 'GPS-SECRET-TRAILING',
  )
  const out = stripImageMetadata('image/gif', gif)!
  assert.deepEqual(Buffer.from(out), bytes(gifHeader, gifLoop, gifControl, gifFrame, gifControl, gifLocalFrame, [0x3b]))
  assert.ok(!has(out, 'SECRET'))
})

test('GIF: text smuggled behind a looping extension, and broken GIFs, are not stored', () => {
  const smuggled = bytes(
    gifHeader, [0x21, 0xff, 11], 'NETSCAPE2.0', [3, 1, 0, 0], subBlocks('GPS-SECRET'),
    gifFrame, [0x3b],
  )
  assert.ok(!has(stripImageMetadata('image/gif', smuggled)!, 'SECRET'))
  assert.equal(stripImageMetadata('image/gif', bytes(gifHeader, [0x21, 0xfe, 9], 'short')), null)
  assert.equal(stripImageMetadata('image/gif', bytes(gifHeader, [0x77, 1, 2, 3])), null)
  assert.equal(stripImageMetadata('image/gif', bytes(gifHeader, [0x3b])), null) // no picture
  // A clean GIF that lost only its trailer is repaired, not refused.
  assert.deepEqual(
    Buffer.from(stripImageMetadata('image/gif', bytes(gifHeader, gifFrame))!),
    bytes(gifHeader, gifFrame, [0x3b]),
  )
})

// ---------- MP4 / MOV ----------

const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b }
const box = (type: string | number[], ...payload: (Uint8Array | number[] | string)[]) => {
  const body = bytes(...payload)
  return bytes(u32(8 + body.length), typeof type === 'string' ? type : new Uint8Array(type), body)
}
const ftyp = box('ftyp', 'isom', u32(512), 'isomiso2')
const movie = () => {
  const mvhd = box('mvhd', [0, 0, 0, 0], u32(0x11111111), u32(0x22222222), 'MVHD-REST')
  const tkhd = box('tkhd', [0, 0, 0, 3], u32(0x33333333), u32(0x44444444), 'TKHD-REST')
  const mdhd = box('mdhd', [1, 0, 0, 0], new Uint8Array(16).fill(0x55), 'MDHD-REST')
  const stco = box('stco', [0, 0, 0, 0], u32(1), u32(0)) // offset patched below
  const trak = box('trak', tkhd,
    box('mdia', mdhd, box('hdlr', [0, 0, 0, 0, 0, 0, 0, 0], 'vide'),
      box('minf', box('stbl', box('stsd', [0, 0, 0, 0], u32(0)), stco))),
    box('udta', 'GPS-SECRET-TRACK'))
  const moov = box('moov', mvhd,
    box('udta', box([0xa9, 0x78, 0x79, 0x7a], '+41.8240-071.4128/ GPS-SECRET-PHONE')),
    box('meta', [0, 0, 0, 0], 'com.apple.quicktime.location.ISO6709 GPS-SECRET-META'),
    box('uuid', new Uint8Array(16), 'GPS-SECRET-XMP'),
    box([0xa9, 0x74, 0x6f, 0x6f], 'GPS-SECRET-DEVICE'),
    trak)
  const mdat = box('mdat', 'VIDEO-FRAME-DATA')
  const file = bytes(ftyp, box('free', 'GPS-SECRET-FREE'), moov, mdat)
  const dataAt = file.length - mdat.length + 8
  file.writeUInt32BE(dataAt, file.indexOf('stco') + 12) // a true chunk offset
  return { file, dataAt }
}

test('MP4: phone GPS, device, XMP and clocks zeroed in place; offsets and picture exact', async () => {
  const { file, dataAt } = movie()
  const out = new Uint8Array(await (await stripVideoMetadata(new Blob([file]), 'video/mp4'))!.arrayBuffer())
  assert.equal(out.length, file.length, 'same size, so every chunk offset still points true')
  assert.ok(!has(out, 'SECRET') && !has(out, '41.8240') && !has(out, 'quicktime.location'))
  assert.equal(Buffer.from(out).readUInt32BE(Buffer.from(out).indexOf('stco') + 12), dataAt)
  assert.equal(asciiAt(out, dataAt, 16), 'VIDEO-FRAME-DATA')
  for (const kept of ['MVHD-REST', 'TKHD-REST', 'MDHD-REST', 'vide', 'isom']) assert.ok(has(out, kept), kept)
  // The three clocks are zero; the box sizes around them are untouched.
  const at = (s: string) => Buffer.from(out).indexOf(s)
  assert.ok(out.slice(at('mvhd') + 8, at('mvhd') + 16).every((b) => b === 0))
  assert.ok(out.slice(at('mdhd') + 8, at('mdhd') + 24).every((b) => b === 0))
  assert.equal(asciiAt(out, at('moov') + 8, 4), 'mvhd')
  // The same container as a phone .mov, a 64-bit mdat, and an mdat that
  // runs to the end of the file all clean the same way.
  assert.ok(await stripVideoMetadata(new Blob([file]), 'video/quicktime'))
  const large = bytes(u32(1), 'mdat', Buffer.from([0, 0, 0, 0, 0, 0, 0, 32]), 'VIDEO-FRAME-DATA')
  assert.ok(await stripVideoMetadata(new Blob([bytes(ftyp, box('moov'), large)]), 'video/mp4'))
  const open = bytes(u32(0), 'mdat', 'VIDEO-FRAME-DATA')
  assert.ok(await stripVideoMetadata(new Blob([bytes(ftyp, box('moov'), open)]), 'video/mp4'))
})

test('MP4: broken, compressed-header and picture-less files are refused', async () => {
  const { file } = movie()
  assert.equal(await stripVideoMetadata(new Blob([file.subarray(0, file.length - 5)]), 'video/mp4'), null)
  assert.equal(await stripVideoMetadata(new Blob([bytes(ftyp, box('moov', box('cmov', 'x')), box('mdat', 'y'))]), 'video/mp4'), null)
  assert.equal(await stripVideoMetadata(new Blob([bytes(ftyp, box('moov'))]), 'video/mp4'), null)
  assert.equal(await stripVideoMetadata(new Blob([bytes(ftyp, box('mdat', 'y'))]), 'video/mp4'), null)
})

function asciiAt(b: Uint8Array, start: number, length: number) {
  return Buffer.from(b.subarray(start, start + length)).toString('latin1')
}

// ---------- WebM ----------

const vint = (n: number) => n < 127 ? Buffer.from([0x80 | n])
  : Buffer.from([0x40 | (n >> 8), n & 255])
const el = (id: string, ...payload: (Uint8Array | number[] | string)[]) => {
  const body = bytes(...payload)
  return bytes(Buffer.from(id, 'hex'), vint(body.length), body)
}
const openEl = (id: string, ...payload: (Uint8Array | number[] | string)[]) =>
  bytes(Buffer.from(id, 'hex'), [0xff], ...payload) // unknown size, as streamers write

test('WebM: tags, title, apps, date, names and attachments voided; tracks and frames exact', async () => {
  const info = el('1549A966',
    el('BF', [1, 2, 3, 4]), el('2AD7B1', [0x0f, 0x42, 0x40]), el('4489', Buffer.alloc(8, 7)),
    el('7BA9', 'GPS-SECRET-TITLE'), el('5741', 'GPS-SECRET-APP'), el('4D80', 'GPS-SECRET-MUX'),
    el('4461', Buffer.alloc(8, 9)), el('73A4', 'GPS-SECRET-UID'), el('7384', 'GPS-SECRET-FILE'))
  const tracks = el('1654AE6B', el('BF', [1, 2, 3, 4]), el('AE',
    el('D7', [1]), el('73C5', [1]), el('83', [1]), el('536E', 'GPS-SECRET-NAME'),
    el('86', 'V_VP8'), el('22B59C', 'eng')))
  const cluster = openEl('1F43B675', el('E7', [0]), el('A3', [0x81, 0, 0, 0], 'FRAME-DATA'))
  const webm = bytes(
    el('1A45DFA3', el('4286', [1]), el('42F7', [1]), el('42F2', [4]), el('42F3', [8]),
      el('4282', 'webm'), el('4287', [2]), el('4285', [2])),
    openEl('18538067', el('EC', 'GPS-SECRET-VOID'), info, tracks,
      el('1941A469', 'GPS-SECRET-COVER'), cluster,
      el('1254C367', 'GPS-SECRET-TAGS'), el('1C53BB6B', 'CUES-STAY')),
  )
  const out = new Uint8Array(await (await stripVideoMetadata(new Blob([webm]), 'video/webm'))!.arrayBuffer())
  assert.equal(out.length, webm.length, 'same size, so Cues and SeekHead still point true')
  assert.ok(!has(out, 'SECRET'))
  for (const kept of ['webm', 'V_VP8', 'eng', 'FRAME-DATA', 'CUES-STAY']) assert.ok(has(out, kept), kept)
  assert.ok(Buffer.from(out).includes(Buffer.from([0x0f, 0x42, 0x40])), 'time scale stays')
  // Known sizes everywhere clean the same way.
  const known = bytes(el('1A45DFA3', el('4282', 'webm')),
    el('18538067', info, tracks, el('1F43B675', el('E7', [0]), el('A3', [0x81, 0, 0, 0], 'FRAME-DATA'))))
  const cleaned = new Uint8Array(await (await stripVideoMetadata(new Blob([known]), 'video/webm'))!.arrayBuffer())
  assert.equal(cleaned.length, known.length)
  assert.ok(!has(cleaned, 'SECRET') && has(cleaned, 'FRAME-DATA'))
  assert.equal(await stripVideoMetadata(new Blob([webm.subarray(0, webm.length - 3)]), 'video/webm'), null)
  assert.equal(await stripVideoMetadata(new Blob([bytes(el('1A45DFA3', el('4282', 'webm')), el('18538067', info, tracks))]), 'video/webm'), null)
})

// ---------- PDF ----------

async function pdfFixture(mutate?: (doc: PDFDocument) => void) {
  const doc = await PDFDocument.create()
  const page = doc.addPage([300, 300])
  doc.addPage([300, 300])
  const field = doc.getForm().createTextField('customer')
  field.setText('Alex')
  field.addToPage(page, { x: 20, y: 20, width: 120, height: 20 })
  doc.setTitle('SECRET-TITLE'); doc.setAuthor('SECRET-AUTHOR'); doc.setCreator('SECRET-CREATOR')
  doc.setProducer('SECRET-PRODUCER'); doc.setSubject('SECRET-SUBJECT'); doc.setKeywords(['SECRET-KEY'])
  doc.setCreationDate(new Date('2020-01-02T03:04:05Z')); doc.setModificationDate(new Date('2020-01-02T03:04:05Z'))
  const context = doc.context
  const xmp = context.register(context.stream('<x>GPS-SECRET-XMP</x>', { Type: 'Metadata', Subtype: 'XML' }))
  doc.catalog.set(PDFName.of('Metadata'), xmp)
  const piece = context.obj({ App: context.obj({ Private: PDFString.of('GPS-SECRET-PIECE') }) })
  doc.catalog.set(PDFName.of('PieceInfo'), piece)
  context.register(context.obj({ Hidden: PDFString.of('GPS-SECRET-ORPHAN') }))
  // An embedded phone JPEG, EXIF and all, reachable from the first page.
  const seg = (m: number, d: Uint8Array) => bytes([255, m, 0, d.length + 2], d)
  const jpeg = bytes([255, 216], seg(225, bytes('Exif\0\0GPS-SECRET-PHOTO')),
    seg(224, bytes('JFIF\0')), [255, 218, 0, 2, 1, 2, 255, 217])
  const image = context.register(context.stream(jpeg, { Type: 'XObject', Subtype: 'Image', Filter: 'DCTDecode' }))
  page.node.set(PDFName.of('WPTestImage'), image)
  mutate?.(doc)
  return doc.save({ useObjectStreams: false })
}

test('PDF: info, XMP, piece info, hidden objects and photo EXIF go; pages and form stay', async () => {
  const fixture = await pdfFixture()
  assert.ok(has(fixture, 'GPS-SECRET-XMP') && has(fixture, 'GPS-SECRET-PHOTO'))
  const result = await stripPdfMetadata(fixture)
  assert.ok(result.ok)
  const out = (result as { bytes: Uint8Array }).bytes
  assert.ok(!has(out, 'SECRET'), 'no planted detail is left in the file')
  assert.ok(has(out, 'JFIF'), 'the embedded photo itself stays')
  const doc = await PDFDocument.load(out, { updateMetadata: false })
  assert.equal(doc.getPageCount(), 2)
  assert.equal(doc.getTitle(), undefined); assert.equal(doc.getAuthor(), undefined)
  assert.equal(doc.getCreator(), undefined); assert.equal(doc.getProducer(), undefined)
  assert.equal(doc.getCreationDate(), undefined); assert.equal(doc.getModificationDate(), undefined)
  assert.equal(doc.catalog.get(PDFName.of('Metadata')), undefined)
  assert.equal(doc.getForm().getTextField('customer').getText(), 'Alex')
})

test('PDF: a signed contract stays exact; password-protected and unreadable files are refused', async () => {
  const signed = await pdfFixture((doc) => {
    const context = doc.context
    const sig = context.register(context.obj({
      Type: 'Sig', ByteRange: context.obj([0, 100, 200, 100]),
      Contents: PDFString.of('signature'),
      SubFilter: PDFName.of('adbe.pkcs7.detached'),
    }))
    doc.catalog.set(PDFName.of('WPTestSig'), sig)
  })
  const signedResult = await stripPdfMetadata(signed)
  assert.ok(signedResult.ok, 'a signed contract is never refused')
  assert.deepEqual((signedResult as { bytes: Uint8Array }).bytes, signed,
    'and not one signed byte changes, so the signature still holds')
  const locked = await pdfFixture((doc) => {
    doc.context.trailerInfo.Encrypt = doc.context.register(doc.context.obj({ Filter: 'Standard', V: 2, R: 3, Length: 128 }))
  })
  const lockedResult = await stripPdfMetadata(locked)
  assert.equal(lockedResult.ok, false)
  assert.match((lockedResult as { error: string }).error, /password/)
  assert.equal((await stripPdfMetadata(bytes('%PDF-1.7\nnot a real document'))).ok, false)
})

// ---------- the one upload door ----------

test('storeFile cleans every accepted type and stores nothing broken', async () => {
  const stored: { key: string; value: any }[] = []
  const env = { MEDIA: { put: async (key: string, value: any) => { stored.push({ key, value }) } } } as any
  const upload = (data: Uint8Array, type: string, purpose: any) =>
    storeFile(env, new File([data as any], 'upload', { type }), purpose)
  const storedBytes = async (i: number) => stored[i].value instanceof Blob
    ? new Uint8Array(await stored[i].value.arrayBuffer()) : stored[i].value

  assert.ok((await upload(bytes(gifHeader, [0x21, 0xfe], subBlocks('GPS-SECRET'), gifFrame, [0x3b]), 'image/gif', 'profile')).ok)
  assert.ok(!has(await storedBytes(0), 'SECRET'))
  assert.ok((await upload(await pdfFixture(), 'application/pdf', 'chat')).ok)
  assert.ok(!has(await storedBytes(1), 'SECRET'))
  assert.ok((await upload(movie().file, 'video/mp4', 'portfolio')).ok)
  assert.ok(!has(await storedBytes(2), 'SECRET'))

  // Where each type is accepted has not moved.
  assert.equal((await upload(await pdfFixture(), 'application/pdf', 'project')).ok, false)
  assert.equal((await upload(movie().file, 'video/mp4', 'verification')).ok, false)
  // And a broken file never reaches storage.
  const before = stored.length
  const broken = movie().file
  assert.equal((await upload(broken.subarray(0, broken.length - 5), 'video/mp4', 'chat')).ok, false)
  assert.equal((await upload(bytes('%PDF-1.7\ngarbage'), 'application/pdf', 'verification')).ok, false)
  assert.equal(stored.length, before)
})
