// Short-lived signed links for viewing one invoice/estimate PDF in
// the app's in-app browser (p341). The browser cannot send the app's
// session token, and minting a public share link for every PDF tap
// rotated that link (killing the one the pro had sent the customer)
// and only worked for the pro at all. This token names one document
// and one user, lives five minutes, is never stored, and the view
// route re-checks that the user still owns/is the customer of the
// document before rendering anything.

import type { Env } from '../types'

export const DOCUMENT_PDF_LINK_MS = 5 * 60_000

const enc = new TextEncoder()

function secret(env: Env): string {
  const k = String(env.SESSION_HMAC_KEY || '').trim()
  if (k) return k
  if ((env.WORKER_ENV || '').toLowerCase() === 'local') return 'pp-document-pdf-local'
  throw new Error('SESSION_HMAC_KEY is required for document PDF links')
}

function b64url(bytes: Uint8Array): string {
  let s = ''
  bytes.forEach((b) => { s += String.fromCharCode(b) })
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromB64url(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)
  const bin = atob(b64)
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0))
}

async function hmacHex(key: string, data: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(data)))
  return [...sig].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** Constant-time for equal-length hex; length itself is public. */
function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

export type DocumentPdfClaim = { documentId: string; userId: string; expiresAt: number }

export async function signDocumentPdfLink(
  env: Env,
  documentId: string,
  userId: string,
  now = Date.now(),
): Promise<{ token: string; expiresAt: number }> {
  const expiresAt = now + DOCUMENT_PDF_LINK_MS
  const data = b64url(enc.encode(JSON.stringify({ d: documentId, u: userId, e: expiresAt })))
  return { token: data + '.' + (await hmacHex(secret(env), 'document-pdf:' + data)), expiresAt }
}

export async function readDocumentPdfLink(
  env: Env,
  raw: string,
  now = Date.now(),
): Promise<DocumentPdfClaim | null> {
  const token = String(raw || '').trim()
  const dot = token.lastIndexOf('.')
  if (dot < 8) return null
  const data = token.slice(0, dot)
  const sig = token.slice(dot + 1).toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(sig)) return null
  let expected: string
  try {
    expected = await hmacHex(secret(env), 'document-pdf:' + data)
  } catch {
    return null
  }
  if (!sameHex(expected, sig)) return null
  let parsed: any
  try {
    parsed = JSON.parse(new TextDecoder().decode(fromB64url(data)))
  } catch {
    return null
  }
  if (!parsed || typeof parsed.d !== 'string' || !parsed.d || typeof parsed.u !== 'string' || !parsed.u) return null
  if (typeof parsed.e !== 'number' || parsed.e <= now || parsed.e > now + DOCUMENT_PDF_LINK_MS + 60_000) return null
  return { documentId: parsed.d, userId: parsed.u, expiresAt: parsed.e }
}
