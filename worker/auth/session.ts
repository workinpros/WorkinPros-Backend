// Session tokens + cookie helpers. The raw token rides in an HttpOnly cookie; only its
// SHA-256 hash is stored in D1, so a leaked DB can't reconstruct live sessions.

import type { Context } from 'hono'

export const SESSION_COOKIE = 'pp_session'
export const SESSION_TTL_DAYS = 7

/** Step 12 (CC-16): a Bearer session with less than this much life
 *  left is extended back to a full SESSION_TTL_DAYS on use. */
export const SESSION_RENEW_THRESHOLD_DAYS = 3

/** Round 1: absolute session lifetime. Sliding renewal keeps an
 *  active user signed in, but no session may live past this many
 *  days from its creation — a stolen token has a hard outer bound. */
export const SESSION_ABSOLUTE_DAYS = 90

/** The instant a session created at `createdAt` must die by, or null
 *  when the creation time cannot be parsed. */
export function sessionAbsoluteExpiry(createdAt: string): string | null {
  const start = Date.parse(createdAt)
  if (!Number.isFinite(start)) return null
  return new Date(start + SESSION_ABSOLUTE_DAYS * 86_400_000).toISOString().replace(/\.\d+Z$/, '.000Z')
}

/** True when a still-valid session is inside the renewal window. */
export function sessionRenewalDue(expiresAt: string, nowMs = Date.now()): boolean {
  const remaining = Date.parse(expiresAt) - nowMs
  return Number.isFinite(remaining) && remaining >= 0 && remaining < SESSION_RENEW_THRESHOLD_DAYS * 86_400_000
}

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export function generateToken(): string {
  return toHex(crypto.getRandomValues(new Uint8Array(32)).buffer)
}

export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return toHex(digest)
}

export function expiryIso(days = SESSION_TTL_DAYS): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().replace(/\.\d+Z$/, '.000Z')
}

// Readable (non-HttpOnly) hint cookie carrying only the role, so public/marketing pages can send a
// logged-in user straight to their dashboard without an API round-trip. The real auth is the
// HttpOnly session cookie + server-side validation; this cookie is never trusted for authorization.
export const AUTHED_COOKIE = 'pp_authed'

/** Prefer the request scheme so local HTTP (wrangler often still has WORKER_ENV=production) can set cookies. */
export function cookieSecure(c: Context): boolean {
  try {
    const url = new URL(c.req.url)
    if (url.protocol === 'https:') return true
    const fwd = (c.req.header('X-Forwarded-Proto') || '').split(',')[0].trim().toLowerCase()
    return fwd === 'https'
  } catch {
    return c.env.WORKER_ENV !== 'local'
  }
}

export function setSessionCookie(c: Context, token: string, role?: string): void {
  const secure = cookieSecure(c)
  const maxAge = SESSION_TTL_DAYS * 86_400
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ]
  if (secure) parts.push('Secure')
  c.header('Set-Cookie', parts.join('; '), { append: true })

  if (role) {
    const hint = [`${AUTHED_COOKIE}=${role}`, 'Path=/', 'SameSite=Lax', `Max-Age=${maxAge}`]
    if (secure) hint.push('Secure')
    c.header('Set-Cookie', hint.join('; '), { append: true })
  }
}

export function clearSessionCookie(c: Context): void {
  const secure = cookieSecure(c)
  const sess = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0']
  const hint = [`${AUTHED_COOKIE}=`, 'Path=/', 'SameSite=Lax', 'Max-Age=0']
  if (secure) { sess.push('Secure'); hint.push('Secure') }
  c.header('Set-Cookie', sess.join('; '), { append: true })
  c.header('Set-Cookie', hint.join('; '), { append: true })
}

export function readSessionCookie(c: Context): string | null {
  const raw = c.req.header('Cookie') ?? ''
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k === SESSION_COOKIE) return v.join('=') || null
  }
  return null
}

/** Native apps send the same unguessable session token as Authorization: Bearer. */
export function readBearerToken(c: Context): string | null {
  const header = c.req.header('Authorization') ?? ''
  const match = header.match(/^Bearer\s+(\S+)/i)
  return match?.[1] ?? null
}

export function readSessionToken(c: Context): string | null {
  return readBearerToken(c) || readSessionCookie(c)
}

export function isMobileClient(c: Context): boolean {
  return (c.req.header('X-WorkinPros-Client') || '').trim().toLowerCase() === 'mobile'
}

/** Cookie session for the website; also return the raw token for SecureStore on mobile. */
export function withMobileSession<T extends Record<string, unknown>>(
  c: Context,
  body: T,
  session: string,
): T & { session_token?: string } {
  if (isMobileClient(c) || readBearerToken(c)) {
    return { ...body, session_token: session }
  }
  return body
}
