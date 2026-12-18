// Minimal JWS (ES256) verification with X.509 certificate-chain anchoring,
// built for Apple App Store Server Notifications. Phase 2 provides the full
// verification machinery: the JWS signature is checked against the leaf
// certificate in the x5c header, every certificate in the chain must be
// signed by the next one, and the chain must anchor at a trusted root —
// either the chain's own root certificate matches a trusted root public key,
// or a trusted root signed the chain's last certificate. Phase 3 supplies
// Apple's root CA public key through configuration; tests supply their own
// generated CA, so the machinery is exercised end to end without Apple.

function b64UrlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')
  return b64ToBytes(b64)
}

function b64ToBytes(s: string): Uint8Array {
  const bin = atob(s.replace(/\s+/g, ''))
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export function bytesToB64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

function bytesToText(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes)
}

// --- tiny DER reader (just enough for X.509 certificates) ---
type Tlv = { tag: number; start: number; headerLen: number; len: number; end: number }

function readTlv(bytes: Uint8Array, off: number): Tlv {
  const tag = bytes[off]
  let i = off + 1
  let len = bytes[i++]
  if (len & 0x80) {
    const n = len & 0x7f
    len = 0
    for (let k = 0; k < n; k++) len = (len << 8) | bytes[i++]
  }
  return { tag, start: off, headerLen: i - off, len, end: i + len }
}

function childrenOf(bytes: Uint8Array, tlv: Tlv): Tlv[] {
  const out: Tlv[] = []
  let off = tlv.start + tlv.headerLen
  while (off < tlv.end) {
    const child = readTlv(bytes, off)
    out.push(child)
    off = child.end
  }
  return out
}

type CertParts = { tbs: Uint8Array; signatureDer: Uint8Array; spki: Uint8Array }

function certParts(der: Uint8Array): CertParts {
  const cert = readTlv(der, 0)
  const parts = childrenOf(der, cert)
  if (parts.length < 3) throw new Error('bad certificate')
  const tbsTlv = parts[0]
  const tbsKids = childrenOf(der, tbsTlv)
  // tbsCertificate: [0] version (optional), serial, alg, issuer, validity,
  // subject, subjectPublicKeyInfo, ...
  const hasVersion = tbsKids[0] && tbsKids[0].tag === 0xa0
  const spkiTlv = tbsKids[hasVersion ? 6 : 5]
  if (!spkiTlv) throw new Error('no spki')
  const sigBits = parts[2]
  const sigStart = sigBits.start + sigBits.headerLen
  if (der[sigStart] !== 0) throw new Error('bad signature bit string')
  return {
    tbs: der.slice(tbsTlv.start, tbsTlv.end),
    signatureDer: der.slice(sigStart + 1, sigBits.end),
    spki: der.slice(spkiTlv.start, spkiTlv.end),
  }
}

/** ECDSA signatures inside certificates are DER (SEQ of two INTEGERs);
 *  WebCrypto wants the raw R||S form. */
/** Curve parameters from the SPKI algorithm OID: P-384 (Apple Root CA - G3)
 *  or P-256 (everything else in Apple's signing chain, and the test CAs). */
function curveOfSpki(spkiDer: Uint8Array): { namedCurve: 'P-256' | 'P-384'; hash: 'SHA-256' | 'SHA-384'; size: number } {
  const p384Oid = [0x06, 0x05, 0x2b, 0x81, 0x04, 0x00, 0x22]
  outer: for (let i = 0; i + p384Oid.length <= spkiDer.length; i++) {
    for (let j = 0; j < p384Oid.length; j++) if (spkiDer[i + j] !== p384Oid[j]) continue outer
    return { namedCurve: 'P-384', hash: 'SHA-384', size: 48 }
  }
  return { namedCurve: 'P-256', hash: 'SHA-256', size: 32 }
}

function ecdsaDerToRaw(der: Uint8Array, size = 32): Uint8Array {
  const seq = readTlv(der, 0)
  const ints = childrenOf(der, seq)
  if (ints.length !== 2) throw new Error('bad ecdsa signature')
  const raw = new Uint8Array(size * 2)
  for (let k = 0; k < 2; k++) {
    const t = ints[k]
    let v = der.slice(t.start + t.headerLen, t.end)
    while (v.length > 1 && v[0] === 0) v = v.slice(1)
    if (v.length > size) throw new Error('ecdsa integer too long')
    raw.set(v, k * size + (size - v.length))
  }
  return raw
}

async function verifyEcdsa(spkiDer: Uint8Array, rawSig: Uint8Array, data: Uint8Array): Promise<boolean> {
  const curve = curveOfSpki(spkiDer)
  const key = await crypto.subtle.importKey(
    'spki', spkiDer as BufferSource, { name: 'ECDSA', namedCurve: curve.namedCurve }, false, ['verify'],
  )
  return crypto.subtle.verify(
    { name: 'ECDSA', hash: curve.hash }, key,
    rawSig as BufferSource, data as BufferSource,
  )
}

async function certSignedBy(certDer: Uint8Array, issuerSpkiDer: Uint8Array): Promise<boolean> {
  const parts = certParts(certDer)
  return verifyEcdsa(issuerSpkiDer, ecdsaDerToRaw(parts.signatureDer, curveOfSpki(issuerSpkiDer).size), parts.tbs)
}

/** p453 (audit 236): validity window (notBefore/notAfter) of one cert.
 *  tbsCertificate children: [0] version (optional), serial, algorithm,
 *  issuer, validity — validity holds two Time values (UTCTime 0x17 or
 *  GeneralizedTime 0x18). Returns null when the shape is not parseable. */
function certValidityMs(der: Uint8Array): { from: number; to: number } | null {
  try {
    const cert = readTlv(der, 0)
    const parts = childrenOf(der, cert)
    const tbsKids = childrenOf(der, parts[0])
    const hasVersion = tbsKids[0] && tbsKids[0].tag === 0xa0
    const validity = tbsKids[hasVersion ? 4 : 3]
    if (!validity) return null
    const times = childrenOf(der, validity)
    if (times.length !== 2) return null
    const parse = (t: Tlv): number | null => {
      const s = bytesToText(der.slice(t.start + t.headerLen, t.end)).trim()
      if (t.tag === 0x17) {
        const m = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s)
        if (!m) return null
        const yy = Number(m[1])
        return Date.UTC(yy < 50 ? 2000 + yy : 1900 + yy, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]))
      }
      const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s)
      if (!m) return null
      return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]))
    }
    const from = parse(times[0])
    const to = parse(times[1])
    if (from === null || to === null) return null
    return { from, to }
  } catch { return null }
}

function derContains(der: Uint8Array, needle: number[]): boolean {
  outer: for (let i = 0; i + needle.length <= der.length; i++) {
    for (let j = 0; j < needle.length; j++) if (der[i + j] !== needle[j]) continue outer
    return true
  }
  return false
}

// Apple OID arc 1.2.840.113635.100.6 (DER value bytes), the WWDR
// intermediate mark .2.1, and the App Store leaf mark .11.1.
const APPLE_ARC = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x63, 0x64, 0x06]
const APPLE_LEAF_OID = [...APPLE_ARC, 0x0b, 0x01]
const APPLE_INTERMEDIATE_OID = [...APPLE_ARC, 0x02, 0x01]

export type VerifiedJws = { header: any; payload: any }

/**
 * Verify an ES256 JWS whose header carries an x5c certificate chain.
 * trustedRootSpkiB64: base64 (standard) DER SubjectPublicKeyInfo of trusted
 * roots. Returns the parsed header/payload, or throws on any failure.
 */
export async function verifyJwsEs256Chain(
  token: string, trustedRootSpkiB64: string[],
): Promise<VerifiedJws> {
  const parts = String(token || '').split('.')
  if (parts.length !== 3) throw new Error('malformed jws')
  const header = JSON.parse(bytesToText(b64UrlToBytes(parts[0])))
  if (header.alg !== 'ES256') throw new Error('unexpected alg')
  const x5c: string[] = Array.isArray(header.x5c) ? header.x5c : []
  if (x5c.length < 2) throw new Error('x5c chain too short')
  const certs = x5c.map((c) => b64ToBytes(c))

  // JWS signature against the leaf certificate's public key.
  const leaf = certParts(certs[0])
  const signature = b64UrlToBytes(parts[2])
  const signingInput = new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
  if (!(await verifyEcdsa(leaf.spki, signature, signingInput))) {
    throw new Error('jws signature invalid')
  }

  // Every certificate is signed by the next one in the chain.
  for (let i = 0; i < certs.length - 1; i++) {
    const issuerSpki = certParts(certs[i + 1]).spki
    if (!(await certSignedBy(certs[i], issuerSpki))) throw new Error('chain signature invalid')
  }

  // p453 (audit 236): every certificate must be inside its validity
  // window TODAY — an expired leaf or intermediate fails, exactly as
  // Apple's own verification requires. The trusted root itself is the
  // anchor configured by the operator and is exempt.
  const nowMs = Date.now()
  for (let i = 0; i < certs.length - 1; i++) {
    const v = certValidityMs(certs[i])
    if (!v) throw new Error('certificate validity unparseable')
    if (nowMs < v.from || nowMs > v.to) throw new Error('certificate expired or not yet valid')
  }
  // Apple's required certificate marks: when a chain carries Apple's
  // OID arc at all (real App Store chains do), the leaf must carry the
  // App Store leaf mark and the intermediate the WWDR mark. Test-CA
  // chains without the arc stay governed by the root anchor alone.
  if (certs.length >= 3 && derContains(certs[0], APPLE_ARC)) {
    if (!derContains(certs[0], APPLE_LEAF_OID)) throw new Error('leaf missing Apple App Store OID')
    if (!derContains(certs[1], APPLE_INTERMEDIATE_OID)) throw new Error('intermediate missing Apple WWDR OID')
  }

  // Anchor: the chain's last certificate IS a trusted root (same public
  // key), or a trusted root signed it.
  const trusted = trustedRootSpkiB64.map((s) => b64ToBytes(s))
  const lastSpkiB64 = bytesToB64(certParts(certs[certs.length - 1]).spki)
  let anchored = trusted.some((t) => bytesToB64(t) === lastSpkiB64)
  if (!anchored) {
    for (const t of trusted) {
      if (await certSignedBy(certs[certs.length - 1], t)) { anchored = true; break }
    }
  }
  if (!anchored) throw new Error('chain not anchored at a trusted root')

  const payload = JSON.parse(bytesToText(b64UrlToBytes(parts[1])))
  return { header, payload }
}
