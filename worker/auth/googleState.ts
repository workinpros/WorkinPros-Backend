// Google web OAuth state, sealed the same way Apple's is (audit #70):
// the chosen role/mode ride in an HMAC-signed token instead of a plain
// "nonce.role.mode" string, so editing them in the callback URL
// invalidates the state instead of quietly changing the sign-in path
// (e.g. flipping a login into a realtor signup to skip its checks).
// The signed material is domain-prefixed so an Apple state signature
// can never be replayed as a Google one, or the reverse.

import type { Env } from '../types'

export interface GoogleOAuthState {
  /** Nonce — also stored in the pp_oauth_state CSRF cookie. */
  n: string
  /** Chosen role, or 'none' when the start URL named none. */
  r: string
  m: 'login' | 'signup'
  t: number
}

const enc = new TextEncoder()

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function bytesToB64url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function b64urlToBytes(s: string): Uint8Array {
  const pad = s.replace(/-/g, '+').replace(/_/g, '/')
  const padded = pad + '='.repeat((4 - (pad.length % 4)) % 4)
  const bin = atob(padded)
  return Uint8Array.from(bin, (c) => c.charCodeAt(0))
}

async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return toHex(await crypto.subtle.sign('HMAC', key, enc.encode(data)))
}

function stateSecret(env: Env): string {
  const k = String(env.SESSION_HMAC_KEY || '').trim()
  if (k) return k
  if ((env.WORKER_ENV || '').toLowerCase() === 'local') return 'pp-google-state-local'
  throw new Error('SESSION_HMAC_KEY is required for Google sign-in')
}

export async function signGoogleState(env: Env, payload: Omit<GoogleOAuthState, 't'>): Promise<string> {
  const body: GoogleOAuthState = { ...payload, t: Date.now() }
  const data = bytesToB64url(enc.encode(JSON.stringify(body)))
  const sig = await hmacHex(stateSecret(env), 'google-state:' + data)
  return `${data}.${sig}`
}

export async function readGoogleState(env: Env, raw: string, maxAgeMs = 10 * 60_000): Promise<GoogleOAuthState | null> {
  const token = String(raw || '').trim()
  const dot = token.lastIndexOf('.')
  if (dot < 8) return null
  const data = token.slice(0, dot)
  const sig = token.slice(dot + 1)
  if (!/^[0-9a-f]{64}$/i.test(sig)) return null
  const expected = await hmacHex(stateSecret(env), 'google-state:' + data)
  if (expected.toLowerCase() !== sig.toLowerCase()) return null
  let parsed: GoogleOAuthState
  try {
    parsed = JSON.parse(new TextDecoder().decode(b64urlToBytes(data))) as GoogleOAuthState
  } catch {
    return null
  }
  if (!parsed || (parsed.m !== 'login' && parsed.m !== 'signup')) return null
  if (typeof parsed.n !== 'string' || !parsed.n) return null
  if (typeof parsed.t !== 'number' || Date.now() - parsed.t > maxAgeMs || parsed.t > Date.now() + 60_000) return null
  return { n: parsed.n, r: String(parsed.r || ''), m: parsed.m, t: parsed.t }
}
