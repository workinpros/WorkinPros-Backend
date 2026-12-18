// Sign in with Apple. Website uses the Services ID (`APPLE_CLIENT_ID`) and a
// form_post callback. The official iPhone app uses the bundle id as the token
// audience. Identity tokens are verified against Apple's JWKS — no .p8 key.

import type { Env } from '../types'

export const APPLE_ISS = 'https://appleid.apple.com'
export const DEFAULT_APPLE_BUNDLE_ID = 'com.workinpros.app'

export function appleClientId(env: Env): string {
  return String(env.APPLE_CLIENT_ID || '').trim()
}

export function appleBundleId(env: Env): string {
  return String(env.APPLE_BUNDLE_ID || DEFAULT_APPLE_BUNDLE_ID).trim() || DEFAULT_APPLE_BUNDLE_ID
}

export function appleWebConfigured(env: Env): boolean {
  return !!appleClientId(env)
}

export function appleNativeConfigured(env: Env): boolean {
  return !!appleBundleId(env)
}

export function appleAudiences(env: Env): string[] {
  return [...new Set([appleClientId(env), appleBundleId(env)].filter(Boolean))]
}

export function appleRedirectUri(origin: string): string {
  return `${origin}/api/auth/apple/callback`
}

export interface AppleProfile {
  sub: string
  email?: string
  email_verified: boolean
  name?: string
}

export interface AppleOAuthState {
  r: string
  m: 'login' | 'signup'
  next: string
  ref: string
  legal: string
  t: number
}

const enc = new TextEncoder()

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function b64urlToBytes(s: string): Uint8Array {
  const pad = s.replace(/-/g, '+').replace(/_/g, '/')
  const padded = pad + '='.repeat((4 - (pad.length % 4)) % 4)
  const bin = atob(padded)
  return Uint8Array.from(bin, (c) => c.charCodeAt(0))
}

function bytesToB64url(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export function parseAppleFullName(raw: unknown): string {
  if (!raw) return ''
  if (typeof raw === 'string') return raw.trim().slice(0, 120)
  if (typeof raw !== 'object') return ''
  const o = raw as { givenName?: string; familyName?: string; firstName?: string; lastName?: string }
  const first = String(o.givenName || o.firstName || '').trim()
  const last = String(o.familyName || o.lastName || '').trim()
  return `${first} ${last}`.trim().slice(0, 120)
}

export function parseAppleUserForm(raw: unknown): { email?: string; name?: string } {
  if (!raw) return {}
  let obj: any = raw
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw) } catch { return {} }
  }
  if (!obj || typeof obj !== 'object') return {}
  const email = obj.email ? String(obj.email).trim().toLowerCase() : ''
  const name = parseAppleFullName(obj.name)
  return { email: email || undefined, name: name || undefined }
}

async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return toHex(await crypto.subtle.sign('HMAC', key, enc.encode(data)))
}

function stateSecret(env: Env): string {
  const k = String(env.SESSION_HMAC_KEY || '').trim()
  if (k) return k
  if ((env.WORKER_ENV || '').toLowerCase() === 'local') return 'pp-apple-state-local'
  throw new Error('SESSION_HMAC_KEY is required for Sign in with Apple')
}

export async function signAppleState(env: Env, payload: Omit<AppleOAuthState, 't'>): Promise<string> {
  const body: AppleOAuthState = { ...payload, t: Date.now() }
  const json = JSON.stringify(body)
  const data = bytesToB64url(enc.encode(json))
  const sig = await hmacHex(stateSecret(env), data)
  return `${data}.${sig}`
}

export async function readAppleState(env: Env, raw: string, maxAgeMs = 10 * 60_000): Promise<AppleOAuthState | null> {
  const token = String(raw || '').trim()
  const dot = token.lastIndexOf('.')
  if (dot < 8) return null
  const data = token.slice(0, dot)
  const sig = token.slice(dot + 1)
  if (!/^[0-9a-f]{64}$/i.test(sig)) return null
  const expected = await hmacHex(stateSecret(env), data)
  if (expected.toLowerCase() !== sig.toLowerCase()) return null
  let parsed: AppleOAuthState
  try {
    parsed = JSON.parse(new TextDecoder().decode(b64urlToBytes(data))) as AppleOAuthState
  } catch {
    return null
  }
  if (!parsed || (parsed.m !== 'login' && parsed.m !== 'signup')) return null
  if (typeof parsed.t !== 'number' || Date.now() - parsed.t > maxAgeMs || parsed.t > Date.now() + 60_000) return null
  return {
    r: String(parsed.r || ''),
    m: parsed.m,
    next: String(parsed.next || ''),
    ref: String(parsed.ref || ''),
    legal: String(parsed.legal || ''),
    t: parsed.t,
  }
}

export function buildAppleAuthUrl(env: Env, origin: string, state: string): string {
  const params = new URLSearchParams({
    client_id: appleClientId(env),
    redirect_uri: appleRedirectUri(origin),
    response_type: 'code id_token',
    response_mode: 'form_post',
    scope: 'name email',
    state,
  })
  return `https://appleid.apple.com/auth/authorize?${params.toString()}`
}

export interface AppleJwk {
  kty: string
  kid?: string
  use?: string
  alg?: string
  crv?: string
  x?: string
  y?: string
  n?: string
  e?: string
}

async function appleSignatureOk(
  alg: string,
  jwk: AppleJwk,
  data: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  if (alg === 'RS256') {
    if (!jwk.n || !jwk.e) return false
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    )
    return crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, data)
  }
  if (alg === 'ES256') {
    if (!jwk.x || !jwk.y) return false
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, ext: true },
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    )
    return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, data)
  }
  return false
}

export async function verifyAppleJwt(
  token: string,
  audiences: string[],
  keys: AppleJwk[],
): Promise<AppleProfile> {
  const parts = String(token || '').trim().split('.')
  if (parts.length !== 3) throw new Error('Apple token required')
  if (token.length > 8192) throw new Error('Apple token required')
  const [h, p, s] = parts
  let header: { alg?: string; kid?: string }
  let payload: any
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlToBytes(h)))
    payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(p)))
  } catch {
    throw new Error('Invalid Apple token')
  }
  const alg = String(header.alg || '').toUpperCase()
  const jwk = keys.find((k) => k.kid && k.kid === header.kid)
  if (!jwk) throw new Error('Invalid Apple token')
  const ok = await appleSignatureOk(alg, jwk, enc.encode(`${h}.${p}`), b64urlToBytes(s))
  if (!ok) throw new Error('Invalid Apple token')
  if (payload?.iss !== APPLE_ISS) throw new Error('Invalid Apple token issuer')
  const aud = Array.isArray(payload?.aud) ? String(payload.aud[0] || '') : String(payload?.aud || '')
  if (!audiences.includes(aud)) throw new Error('Apple token was not issued for this app')
  const exp = Number(payload?.exp || 0)
  if (!exp || exp * 1000 < Date.now() - 60_000) throw new Error('Apple token expired')
  const sub = String(payload?.sub || '').trim()
  if (!sub || sub.length > 128) throw new Error('Invalid Apple token')
  const email = payload?.email ? String(payload.email).trim().toLowerCase() : ''
  const verified = payload?.email_verified === true || payload?.email_verified === 'true'
  return {
    sub,
    email: email || undefined,
    email_verified: !email || verified,
    name: payload?.name ? String(payload.name) : undefined,
  }
}

let jwksCache: { at: number; keys: AppleJwk[] } | null = null

export async function fetchAppleJwks(fetcher: typeof fetch = fetch, fresh = false): Promise<AppleJwk[]> {
  if (!fresh && jwksCache && Date.now() - jwksCache.at < 6 * 60 * 60_000) return jwksCache.keys
  const res = await fetcher('https://appleid.apple.com/auth/keys')
  const data = (await res.json().catch(() => ({}))) as { keys?: AppleJwk[] }
  if (!res.ok || !Array.isArray(data.keys) || !data.keys.length) throw new Error('Could not reach Apple sign-in')
  jwksCache = { at: Date.now(), keys: data.keys }
  return data.keys
}

export async function verifyAppleIdentityToken(env: Env, idToken: string): Promise<AppleProfile> {
  const allowed = appleAudiences(env)
  if (!allowed.length) throw new Error('Apple sign-in is not configured')
  try {
    return await verifyAppleJwt(idToken, allowed, await fetchAppleJwks())
  } catch (err) {
    if (!(err instanceof Error) || err.message !== 'Invalid Apple token') throw err
    return verifyAppleJwt(idToken, allowed, await fetchAppleJwks(fetch, true))
  }
}
